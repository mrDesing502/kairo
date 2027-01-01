begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
-- Para que sin la migración fallen las aserciones y no la creación de los ayudantes.
set local check_function_bodies = off;

select no_plan();

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000000a', 'a@kairo.test'),
  ('00000000-0000-0000-0000-00000000000b', 'b@kairo.test');

-- Sello de prueba: contador n del equipo dev.
create function pg_temp.s(n int, dev text default 'pc') returns text language sql as $$
  select '000001700000000-' || lpad(n::text, 6, '0') || '-' || dev
$$;

create function pg_temp.rec(
  p_id text,
  p_fields jsonb default '{"title": "uno"}',
  p_stamps jsonb default null,
  p_created text default '2026-12-27T10:00:00.000Z',
  p_kind text default 'task'
) returns jsonb language sql as $$
  select jsonb_build_object(
    'kind', p_kind, 'id', p_id, 'createdAt', p_created, 'fields', p_fields,
    'stamps', coalesce(p_stamps,
      (select coalesce(jsonb_object_agg(k, pg_temp.s(1)), '{}') from jsonb_object_keys(p_fields) as k))
  )
$$;

create function pg_temp.push(variadic p_records jsonb[]) returns void language sql as $$
  select public.push_records(to_jsonb(p_records))
$$;

create function pg_temp.login(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims',
    case when p_user is null then ''
    else json_build_object('sub', '00000000-0000-0000-0000-00000000000' || p_user, 'role', 'authenticated')::text end,
    true)
$$;

-- Envío que debe rechazarse.
create function pg_temp.bad(p_payload jsonb, p_desc text) returns text language sql as $$
  select throws_ok(format('select public.push_records(%L::jsonb)', p_payload), '22023', null, p_desc)
$$;

-- Estructura y permisos
select has_table('public', 'records', 'existe la tabla records');
select col_is_pk('public', 'records', array['user_id', 'kind', 'id'], 'clave (user_id, kind, id)');
select col_is_unique('public', 'records', array['user_id', 'seq'], 'seq único por usuario');
select ok((select relrowsecurity from pg_class where oid = 'public.records'::regclass), 'RLS activo');
select policies_are('public', 'records', array['records_select_own'], 'solo hay política de lectura');
select table_privs_are('public', 'records', 'authenticated', array['SELECT'], 'authenticated solo lee');
select table_privs_are('public', 'records', 'anon', array[]::text[], 'anon sin permisos de tabla');
select function_privs_are('public', 'push_records', array['jsonb'], 'anon', array[]::text[], 'anon sin push');
select function_privs_are('public', 'pull_records', array['bigint', 'integer'], 'anon', array[]::text[], 'anon sin pull');
select is_definer('public', 'push_records', array['jsonb'], 'push es security definer');
select isnt_definer('public', 'pull_records', array['bigint', 'integer'], 'pull es security invoker');
select is(
  (select proconfig from pg_proc where oid = to_regprocedure('public.push_records(jsonb)')),
  array['search_path=""'], 'push con search_path vacío');
select functions_are('public', array['push_records', 'pull_records',
  -- Cola de órdenes (orders.test.sql comprueba sus permisos).
  'create_order', 'claim_order', 'confirm_order', 'cancel_order', 'renew_order', 'request_approval',
  'resolve_approval', 'use_approval', 'finish_order', 'release_order', 'requeue_expired',
  -- Rutina diaria (daily.test.sql).
  'claim_daily',
  -- La hora con la que los equipos comprueban su reloj (limits.test.sql).
  'server_now'], 'no hay funciones auxiliares expuestas');

-- anon no puede ejecutar nada
set local role anon;
select throws_ok($$select public.push_records('[]')$$, '42501', null, 'anon no ejecuta push');
select throws_ok($$select * from public.pull_records(0)$$, '42501', null, 'anon no ejecuta pull');
select throws_ok($$select * from public.records$$, '42501', null, 'anon no lee la tabla');
reset role;

-- Sin sesión
set local role authenticated;
select pg_temp.login(null);
select throws_ok($$select public.push_records('[]')$$, '42501', 'Sin sesión', 'push sin sesión falla');
select is_empty($$select * from public.pull_records(0)$$, 'pull sin sesión no devuelve nada');

-- Inserción y repetición
select pg_temp.login('a');
select lives_ok($$select pg_temp.push(pg_temp.rec('t1'))$$, 'primer envío');
select lives_ok($$select pg_temp.push(pg_temp.rec('t1'))$$, 'repetir el envío');
select results_eq(
  $$select count(*), min(seq), max(seq) from public.records where id = 't1'$$,
  $$values (1::bigint, 1::bigint, 1::bigint)$$,
  'repetir deja una fila con el mismo seq');

-- El user_id del cliente se ignora
select pg_temp.push(pg_temp.rec('t2') || '{"user_id": "00000000-0000-0000-0000-00000000000b"}');
select is((select user_id::text from public.records where id = 't2'),
  '00000000-0000-0000-0000-00000000000a', 'el usuario sale de la sesión');

-- Fusión por campo
select pg_temp.push(pg_temp.rec('m', '{"title": "t0", "note": "n0"}'));
select pg_temp.push(pg_temp.rec('m', '{"title": "t1", "note": "n0"}',
  jsonb_build_object('title', pg_temp.s(2), 'note', pg_temp.s(1))));
select pg_temp.push(pg_temp.rec('m', '{"title": "t0", "note": "n1"}',
  jsonb_build_object('title', pg_temp.s(1), 'note', pg_temp.s(3))));
select is((select fields from public.records where id = 'm'), '{"title": "t1", "note": "n1"}'::jsonb,
  'se conservan dos ediciones de campos distintos');
select is((select stamps from public.records where id = 'm'),
  jsonb_build_object('title', pg_temp.s(2), 'note', pg_temp.s(3)), 'cada campo con su sello');

create temp table marca as select seq from public.records where id = 'm';
select pg_temp.push(pg_temp.rec('m', '{"title": "viejo"}', jsonb_build_object('title', pg_temp.s(1))));
select is((select fields ->> 'title' from public.records where id = 'm'), 't1', 'un sello menor no pisa');
select pg_temp.push(pg_temp.rec('m', '{"title": "otro"}', jsonb_build_object('title', pg_temp.s(2))));
select is((select fields ->> 'title' from public.records where id = 'm'), 't1', 'mismo sello: gana el servidor');
select is((select fields ->> 'note' from public.records where id = 'm'), 'n1',
  'un campo ausente en el envío se conserva');
select is((select seq from public.records where id = 'm'), (select seq from marca), 'sin cambios no hay seq nuevo');

select pg_temp.push(pg_temp.rec('m', '{"extra": 1}', jsonb_build_object('extra', pg_temp.s(1))));
select is((select fields from public.records where id = 'm'), '{"title": "t1", "note": "n1", "extra": 1}'::jsonb,
  'un campo nuevo se añade');
select ok((select seq from public.records where id = 'm') > (select seq from marca), 'un cambio da seq nuevo');

-- created_at: el menor
update marca set seq = (select seq from public.records where id = 'm');
select pg_temp.push(pg_temp.rec('m', '{}', null, '2026-12-28T10:00:00.000Z'));
select is((select seq from public.records where id = 'm'), (select seq from marca), 'createdAt mayor no cambia nada');
select pg_temp.push(pg_temp.rec('m', '{}', null, '2026-12-26T10:00:00.123Z'));
select is((select created_at from public.records where id = 'm'), '2026-12-26T10:00:00.123Z'::timestamptz,
  'created_at es el menor');
select ok((select seq from public.records where id = 'm') > (select seq from marca), 'createdAt menor da seq nuevo');

-- JSON null es un valor
select pg_temp.push(pg_temp.rec('n', '{"due": null}'));
select is((select fields from public.records where id = 'n'), '{"due": null}'::jsonb, 'null se guarda al crear');
select pg_temp.push(pg_temp.rec('n', '{"title": "x"}'));
select is((select fields from public.records where id = 'n'), '{"due": null, "title": "x"}'::jsonb,
  'null sobrevive a una fusión');
select pg_temp.push(pg_temp.rec('n', '{"title": null}', jsonb_build_object('title', pg_temp.s(5))));
select is((select fields from public.records where id = 'n'), '{"due": null, "title": null}'::jsonb,
  'null con sello mayor pisa el valor');

-- Orden collate "C": "B" va antes que "a"
select pg_temp.push(pg_temp.rec('c', '{"v": "B"}', jsonb_build_object('v', pg_temp.s(1, 'B'))));
select pg_temp.push(pg_temp.rec('c', '{"v": "a"}', jsonb_build_object('v', pg_temp.s(1, 'a'))));
select is((select fields ->> 'v' from public.records where id = 'c'), 'a', '"a" es mayor que "B"');
select pg_temp.push(pg_temp.rec('c', '{"v": "B"}', jsonb_build_object('v', pg_temp.s(1, 'B'))));
select is((select fields ->> 'v' from public.records where id = 'c'), 'a', '"B" no pisa a "a"');

-- Duplicados dentro de un envío
select pg_temp.push(
  pg_temp.rec('d', '{"x": 1}', jsonb_build_object('x', pg_temp.s(2))),
  pg_temp.rec('d', '{"x": 0, "y": 2}', jsonb_build_object('x', pg_temp.s(1), 'y', pg_temp.s(1))));
select results_eq($$select fields from public.records where id = 'd'$$,
  $$values ('{"x": 1, "y": 2}'::jsonb)$$, 'el repetido dentro del envío se fusiona');

-- Validación
select pg_temp.bad('{}', 'rechaza un objeto en vez de array');
select pg_temp.bad('null', 'rechaza JSON null');
select throws_ok($$select public.push_records(null)$$, '22023', null, 'rechaza SQL null');
select pg_temp.bad('[1]', 'rechaza un elemento que no es objeto');
select pg_temp.bad('[null]', 'rechaza un elemento null');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v', p_kind => 'otro')), 'rechaza kind desconocido');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v') - 'kind'), 'rechaza sin kind');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('')), 'rechaza id vacío');
select pg_temp.bad(jsonb_build_array(pg_temp.rec(repeat('x', 201))), 'rechaza id de 201');
select pg_temp.bad(jsonb_build_array(pg_temp.rec(repeat(U&'\+01F600', 101))),
  'rechaza id de 202 unidades UTF-16, como Zod');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v') || '{"id": 5}'), 'rechaza id numérico');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v', p_created => c)), 'rechaza createdAt ' || to_json(c)::text)
from unnest(array[
  '2026-12-27T10:00:00Z', '2026-12-27T10:00:00.000+00:00', '2026-12-27T10:00:00.000000Z',
  '2026-12-27 10:00:00.000Z', E'2026-12-27T10:00:00.000Z\n', '2027-02-29T10:00:00.000Z',
  '2026-13-01T10:00:00.000Z', '2026-12-27T24:00:00.000Z', '2026-12-27T10:00:60.000Z',
  '0000-01-01T00:00:00.000Z', 'infinity'
]) as c;
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v') - 'createdAt'), 'rechaza sin createdAt');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v') || '{"fields": []}'), 'rechaza fields que no es objeto');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v') - 'fields'), 'rechaza sin fields');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v') - 'stamps'), 'rechaza sin stamps');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v') || '{"stamps": "x"}'), 'rechaza stamps que no es objeto');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v', '{"a": 1}', jsonb_build_object('b', pg_temp.s(1)))),
  'rechaza claves distintas');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v', '{"a": 1}', '{}')), 'rechaza campo sin sello');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v', '{}', jsonb_build_object('a', pg_temp.s(1)))),
  'rechaza sello sin campo');
select pg_temp.bad(jsonb_build_array(pg_temp.rec('v', '{"a": 1}', jsonb_build_object('a', m))),
  'rechaza sello ' || m::text)
from unnest(array[
  to_jsonb(pg_temp.s(1) || E'\n'),
  to_jsonb('00000170000000-000001-pc'::text),
  to_jsonb('000001700000000-00001-pc'::text),
  to_jsonb('000001700000000-000001-'::text),
  to_jsonb('000001700000000-000001-p c'::text),
  to_jsonb('000001700000000-000001-' || repeat('a', 65)),
  to_jsonb(U&'00000170000000\0661-000001-pc'::text),
  to_jsonb(1), 'null'::jsonb
]) as m;

select throws_ok(
  $$select pg_temp.push(pg_temp.rec('atomico'), pg_temp.rec('malo', p_kind => 'otro'))$$,
  '22023', null, 'un registro inválido rechaza el envío');
select is_empty($$select 1 from public.records where id = 'atomico'$$, 'el envío es atómico');

select lives_ok($$select pg_temp.push(pg_temp.rec(repeat('x', 200)))$$, 'acepta id de 200');
select lives_ok($$select public.push_records('[]')$$, 'acepta un envío vacío');
select throws_ok(
  $$select public.push_records((select jsonb_agg(pg_temp.rec('l' || n)) from generate_series(1, 201) n))$$,
  '22023', null, 'rechaza 201 registros');
select lives_ok(
  $$select public.push_records((select jsonb_agg(pg_temp.rec('l' || n)) from generate_series(1, 200) n))$$,
  'acepta 200 registros');
select is((select count(*) from public.records where id ~ '^l[0-9]+$'), 200::bigint, 'los 200 quedan guardados');
select is((select count(distinct kind) from public.records), 1::bigint, 'nada inválido se guardó');
select lives_ok(
  $$select public.push_records((select jsonb_agg(pg_temp.rec('k', p_kind => k)) from unnest(array[
    'task', 'suggestion', 'event', 'digest', 'settings', 'focus_day', 'focus_pass', 'focus_log', 'task_log']) k))$$,
  'acepta todos los kinds');

-- pull: orden y límite
select is((select count(*) from public.pull_records(0)), 200::bigint, 'límite por defecto 200');
select is((select count(*) from public.pull_records(0, 1000)), 200::bigint, 'límite máximo 200');
select is((select count(*) from public.pull_records(0, 0)), 1::bigint, 'límite mínimo 1');
select is((select count(*) from public.pull_records(0, -5)), 1::bigint, 'límite negativo se acota');
select is((select count(*) from public.pull_records(0, null)), 200::bigint, 'límite null usa 200');
select results_eq(
  $$select seq from public.pull_records(5, 10)$$,
  $$select seq from public.records where seq > 5 order by seq limit 10$$,
  'devuelve seq > p_after en orden');
select is_empty($$select * from public.pull_records((select max(seq) from public.records))$$, 'al día no hay nada');
select results_eq(
  $$select kind, id, created_at, fields, stamps from public.pull_records(0, 1)$$,
  $$select kind, id, created_at, fields, stamps from public.records order by seq limit 1$$,
  'columnas de pull');

-- Sin escritura directa
select throws_ok(
  $$insert into public.records values (auth.uid(), 'task', 'z', now(), '{}', '{}', 9999)$$,
  '42501', null, 'sin insert directo');
select throws_ok($$update public.records set fields = '{}'$$, '42501', null, 'sin update directo');
select throws_ok($$delete from public.records$$, '42501', null, 'sin delete directo');
select throws_ok($$truncate public.records$$, '42501', null, 'sin truncate');

-- Otro usuario
select pg_temp.login('b');
select is_empty($$select * from public.records$$, 'B no lee lo de A');
select is_empty($$select * from public.pull_records(0)$$, 'B no recibe lo de A');
select pg_temp.push(pg_temp.rec('t1', '{"title": "de B"}', jsonb_build_object('title', pg_temp.s(9))));
select results_eq($$select seq, fields ->> 'title' from public.records$$,
  $$values (1::bigint, 'de B')$$, 'seq independiente por usuario');
-- Con la fila ya creada, el segundo envío pasa por el update.
select pg_temp.push(pg_temp.rec('t1', '{"title": "de B 2"}', jsonb_build_object('title', pg_temp.s(10))));
select is((select fields ->> 'title' from public.records where id = 't1'), 'de B 2', 'B actualiza lo suyo');
select pg_temp.login('a');
select is((select fields ->> 'title' from public.records where kind = 'task' and id = 't1'), 'uno',
  'B no modifica lo de A');
reset role;

delete from auth.users where id = '00000000-0000-0000-0000-00000000000a';
select is((select count(*) from public.records), 1::bigint, 'borrar el usuario borra sus registros');

select * from finish();
rollback;
