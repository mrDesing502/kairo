begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
-- Para que sin la migración fallen las aserciones y no la creación de los ayudantes.
set local check_function_bodies = off;

select no_plan();

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000000a', 'a@kairo.test'),
  ('00000000-0000-0000-0000-00000000000b', 'b@kairo.test');

create function pg_temp.login(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', '00000000-0000-0000-0000-00000000000' || p_user, 'role', 'authenticated')::text, true)
$$;

-- Sello a `p_ahead` de la hora del servidor.
create function pg_temp.s(p_ahead interval default '0') returns text language sql as $$
  select lpad(floor(extract(epoch from now() + p_ahead) * 1000)::bigint::text, 15, '0') || '-000000-pc'
$$;

create function pg_temp.rec(p_id text, p_fields jsonb default '{"title": "uno"}', p_stamp text default pg_temp.s())
returns jsonb language sql as $$
  select jsonb_build_object(
    'kind', 'task', 'id', p_id, 'createdAt', '2026-12-27T10:00:00.000Z', 'fields', p_fields,
    'stamps', (select coalesce(jsonb_object_agg(k, p_stamp), '{}') from jsonb_object_keys(p_fields) as k))
$$;

create function pg_temp.push(variadic p_records jsonb[]) returns void language sql as $$
  select public.push_records(to_jsonb(p_records))
$$;

-- Un campo de `p_kb` KB.
create function pg_temp.big(p_field text, p_kb int) returns jsonb language sql as $$
  select jsonb_build_object(p_field, repeat('x', p_kb * 1024))
$$;

-- La hora del servidor
select ok(not has_function_privilege('anon', 'public.server_now()', 'execute'), 'anon no pide la hora');
select ok(has_function_privilege('authenticated', 'public.server_now()', 'execute'), 'con sesión, sí');
select is(public.server_now(), floor(extract(epoch from now()) * 1000)::bigint, 'en milisegundos');

-- Sellos adelantados
select pg_temp.login('a');
select throws_ok($$select pg_temp.push(pg_temp.rec('f', p_stamp => pg_temp.s('25 hours')))$$,
  'KA004', null, 'rechaza un sello a más de 24 h');
select throws_ok($$select pg_temp.push(pg_temp.rec('g'), pg_temp.rec('f', p_stamp => '999999999999999-999999-x'))$$,
  'KA004', null, 'rechaza el sello máximo');
select is_empty($$select 1 from public.records where id in ('f', 'g')$$, 'no se guarda nada del envío');
select lives_ok($$select pg_temp.push(pg_temp.rec('h', p_stamp => pg_temp.s('1 hour')))$$, 'acepta un sello a 1 h');

-- Lo que ya estaba guardado en el futuro cede ante un sello normal.
insert into public.records values ('00000000-0000-0000-0000-00000000000a', 'task', 'viejo', now(),
  '{"title": "futuro"}', '{"title": "999999999999999-999999-x"}', 1000);
select pg_temp.push(pg_temp.rec('viejo', '{"title": "ahora"}'));
select is((select fields ->> 'title' from public.records where id = 'viejo'), 'ahora',
  'un sello normal reemplaza al adelantado guardado');

-- Tamaños
select lives_ok($$select pg_temp.push(pg_temp.rec('t200', pg_temp.big('notes', 200)))$$, 'acepta un registro de 200 KB');
select throws_ok($$select pg_temp.push(pg_temp.rec('t257', pg_temp.big('notes', 257)))$$,
  '22023', null, 'rechaza un registro de más de 256 KB');
select throws_ok(
  $$select public.push_records((select jsonb_agg(pg_temp.rec('m' || n, pg_temp.big('notes', 200))) from generate_series(1, 11) n))$$,
  '22023', null, 'rechaza un envío de más de 2 MB');
select lives_ok(
  $$select public.push_records((select jsonb_agg(pg_temp.rec('m' || n, pg_temp.big('notes', 200))) from generate_series(1, 9) n))$$,
  'acepta un envío por debajo de 2 MB');
select pg_temp.push(pg_temp.rec('suma', pg_temp.big('a', 150)));
select throws_ok($$select pg_temp.push(pg_temp.rec('suma', pg_temp.big('b', 150)))$$,
  '22023', null, 'rechaza una fila fusionada de más de 256 KB');
select is((select count(*)::int from public.records, jsonb_object_keys(fields) where id = 'suma'), 1,
  'la fila queda como estaba');

-- Tope de registros: 100 000 por usuario.
delete from public.records;
insert into public.records
  select '00000000-0000-0000-0000-00000000000a', 'task', 'r' || n, now(), '{}', '{}', n
  from generate_series(1, 99999) n;
select throws_ok($$select pg_temp.push(pg_temp.rec('n1'), pg_temp.rec('n2'))$$,
  'KA005', null, 'dos nuevos no caben en el último hueco');
select lives_ok($$select pg_temp.push(pg_temp.rec('n1'))$$, 'el registro 100 000 entra');
select throws_ok($$select pg_temp.push(pg_temp.rec('n2'))$$, 'KA005', null, 'el 100 001 no');
select lives_ok($$select pg_temp.push(pg_temp.rec('r1'), pg_temp.rec('n1', '{"title": "dos"}'))$$,
  'con el tope lleno se sigue actualizando');
select pg_temp.login('b');
select lives_ok($$select pg_temp.push(pg_temp.rec('n2'))$$, 'otro usuario no se ve afectado');

-- Tope de órdenes: 20 000.
create function pg_temp.o(n int) returns uuid language sql as $$
  select ('10000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid
$$;
create function pg_temp.mk(n int) returns void language sql as $$
  select public.create_order(pg_temp.o(n), 'trabajo', 'pedido', null, '{claude}', now())
$$;
select pg_temp.login('a');
insert into public.orders (user_id, id, type, request, needs, status, created_at, queued_at)
  select '00000000-0000-0000-0000-00000000000a', pg_temp.o(n), 'trabajo', 'x', '{claude}', 'hecha', now(), now()
  from generate_series(1, 19999) n;
select lives_ok($$select pg_temp.mk(20000)$$, 'la orden 20 000 entra');
select throws_ok($$select pg_temp.mk(20001)$$, 'KA005', null, 'la 20 001 no');
select lives_ok($$select pg_temp.mk(20000)$$, 'repetir una ya creada no choca con el tope');
select pg_temp.login('b');
select lives_ok($$select pg_temp.mk(1)$$, 'otro usuario crea las suyas');

-- Tope de aprobaciones: 20 000.
select pg_temp.login('a');
create temp table ficha as select id, claim_token from public.claim_order('pc', '{claude}');
insert into public.approvals (user_id, id, order_id, action, preview, payload_hash, status)
  select '00000000-0000-0000-0000-00000000000a', gen_random_uuid(), pg_temp.o(1), 'x', '{}', repeat('a', 64), 'usada'
  from generate_series(1, 19999);
create function pg_temp.ask(p_approval uuid) returns void language sql as $$
  select public.request_approval(p_approval, id, claim_token, 'x', '{"a": 1}', repeat('b', 64)) from ficha
$$;
select lives_ok($$select pg_temp.ask('20000000-0000-0000-0000-000000000001')$$, 'la aprobación 20 000 entra');
select lives_ok($$select pg_temp.ask('20000000-0000-0000-0000-000000000001')$$, 'repetirla no choca con el tope');
-- La cola está llena: se reabre una terminada para tener otra reserva.
update public.orders set status = 'en_cola' where id = pg_temp.o(2) and user_id = '00000000-0000-0000-0000-00000000000a';
update ficha set (id, claim_token) = (select id, claim_token from public.claim_order('pc', '{claude}'));
select throws_ok($$select pg_temp.ask('20000000-0000-0000-0000-000000000002')$$, 'KA005', null, 'la 20 001 no');
select pg_temp.login('b');
update ficha set (id, claim_token) = (select id, claim_token from public.claim_order('pc', '{claude}'));
select lives_ok($$select pg_temp.ask('20000000-0000-0000-0000-000000000003')$$, 'otro usuario pide las suyas');

select * from finish();
rollback;
