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
    case when p_user is null then ''
    else json_build_object('sub', '00000000-0000-0000-0000-00000000000' || p_user, 'role', 'authenticated')::text end,
    true)
$$;
create function pg_temp.o(n int) returns uuid language sql as $$
  select ('10000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid
$$;
create function pg_temp.a(n int) returns uuid language sql as $$
  select ('20000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid
$$;
create function pg_temp.mk(n int, device text default null) returns void language sql as $$
  select public.create_order(pg_temp.o(n), 'trabajo', 'pedido ' || n, null, '{claude}', now(), device)
$$;
create function pg_temp.claim(dev text default 'pc') returns int language plpgsql as $$
declare r public.orders;
begin
  select * into r from public.claim_order(dev, '{claude}');
  if r.id is null then return null; end if;
  perform set_config('kairo.ficha', r.claim_token::text, true);
  return right(r.id::text, 12)::int;
end $$;
create function pg_temp.t() returns uuid language sql as $$
  select current_setting('kairo.ficha')::uuid
$$;
create function pg_temp.ask(ap int, ord int) returns void language sql as $$
  select public.request_approval(pg_temp.a(ap), pg_temp.o(ord), pg_temp.t(), 'correo-enviar', '{"para": "x@y.z"}', repeat('a', 64))
$$;
create function pg_temp.req(ap int, ord int, c text default 'a') returns void language sql as $$
  select public.request_approval(pg_temp.a(ap), pg_temp.o(ord), pg_temp.t(), 'correo-enviar', '{"para": "x@y.z"}', repeat(c, 64))
$$;
create function pg_temp.ast(n int, u text default 'a') returns text language sql security definer as $$
  select status from public.approvals where id = pg_temp.a(n) and user_id = ('00000000-0000-0000-0000-00000000000' || u)::uuid
$$;
-- Reclama la orden `ord`, pide la aprobación `ap` y la aprueba.
create function pg_temp.approve(ap int, ord int, c text default 'a') returns void language plpgsql as $$
begin
  perform pg_temp.claim();
  perform pg_temp.req(ap, ord, c);
  perform public.resolve_approval(pg_temp.a(ap), true);
end $$;
create function pg_temp.dev(n int) returns text language sql as $$
  select device from public.orders where id = pg_temp.o(n)
$$;
-- Lo que solo puede hacer la base.
create function pg_temp.expire(n int) returns void language sql security definer as $$
  update public.orders set lease_until = now() - interval '1 second' where id = pg_temp.o(n)
$$;
create function pg_temp.wait(n int, d interval) returns void language sql security definer as $$
  update public.orders set not_before = now() + d where id = pg_temp.o(n)
$$;
create function pg_temp.token(n int) returns uuid language sql security definer as $$
  select closed_token from public.orders where id = pg_temp.o(n) and user_id = '00000000-0000-0000-0000-00000000000a'
$$;
create function pg_temp.clean() returns void language sql security definer as $$
  delete from public.orders
$$;

-- Columnas y permisos
select has_column('public', 'orders', 'device', 'existe device');
select has_column('public', 'orders', 'not_before', 'existe not_before');
select has_column('public', 'orders', 'closed_token', 'existe closed_token');
select ok(has_column_privilege('authenticated', 'public.orders', 'device', 'select'), 'device se lee');
select ok(has_column_privilege('authenticated', 'public.orders', 'not_before', 'select'), 'not_before se lee');
select ok(not has_column_privilege('authenticated', 'public.orders', 'closed_token', 'select'), 'closed_token no se lee');
select is((select count(*) from pg_proc where proname = 'create_order' and pronamespace = 'public'::regnamespace), 1::bigint,
  'una sola firma de create_order');
create temp table fn (sig text);
insert into fn values
  ('public.create_order(uuid,text,text,text,text[],timestamptz,text)'),
  ('public.release_order(uuid,uuid,integer)');
select ok(not has_function_privilege('anon', sig, 'execute'), 'anon sin ' || sig) from fn;
select ok(has_function_privilege('authenticated', sig, 'execute'), 'authenticated con ' || sig) from fn;
select ok((select prosecdef and proconfig = array['search_path=""'] from pg_proc where oid = to_regprocedure(sig)),
  'definer y search_path vacío: ' || sig) from fn;

set local role anon;
select throws_ok($$select public.release_order(gen_random_uuid(), gen_random_uuid(), 0)$$, '42501', null, 'anon: release');
reset role;

set local role authenticated;
select pg_temp.login(null);
select throws_ok($$select public.release_order(pg_temp.o(1), gen_random_uuid(), 0)$$, '42501', 'Sin sesión', 'sin sesión no devuelve');
select pg_temp.login('a');

-- Equipo de la orden
select throws_ok($$select pg_temp.mk(1, 'nevera')$$, '22023', null, 'equipo desconocido al crear');
select lives_ok($$select public.create_order(pg_temp.o(3), 'trabajo', 'x', null, '{claude}', now())$$, 'sin equipo sigue valiendo');
select is(pg_temp.dev(3), null::text, 'cualquiera');
select pg_temp.clean();
select pg_temp.mk(1, 'mac');
select is(pg_temp.claim('pc'), null::int, 'otro equipo no la toma');
select is(pg_temp.claim('telefono'), null::int, 'ni el teléfono');
select is(pg_temp.claim('mac'), 1, 'la toma el suyo');

-- Pedir aprobación la liga al que preparó el trabajo
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim('mac');
select pg_temp.ask(1, 1);
select is(pg_temp.dev(1), 'mac', 'queda ligada a quien la tenía');
select public.resolve_approval(pg_temp.a(1), true);
select is(pg_temp.claim('pc'), null::int, 'aprobada desde otro equipo, no la ejecuta otro');
select is(pg_temp.claim('mac'), 1, 'la ejecuta quien la preparó');

-- Devolver a la cola
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select throws_ok(format('select public.release_order(pg_temp.o(1), pg_temp.t(), %s)', d), '22023', null, 'espera inválida: ' || d)
from unnest(array['-1', '86401', 'null']) as d;
select throws_ok($$select public.release_order(pg_temp.o(1), gen_random_uuid(), 0)$$, 'KA002', null, 'ficha ajena');
select throws_ok($$select public.release_order(pg_temp.o(1), null, 0)$$, 'KA002', null, 'sin ficha');
select throws_ok($$select public.release_order(pg_temp.o(99), pg_temp.t(), 0)$$, 'P0002', null, 'no existe');
select is(public.release_order(pg_temp.o(1), pg_temp.t(), 1800), 'en_cola', 'sin efectos vuelve a la cola');
select results_eq($$select status, claimed_by, lease_until, not_before from public.orders$$,
  $$values ('en_cola'::text, null::text, null::timestamptz, now() + interval '30 minutes')$$, 'con espera y sin reserva');
select throws_ok($$select public.release_order(pg_temp.o(1), pg_temp.t(), 0)$$, 'KA002', null, 'no se devuelve dos veces');
select is(pg_temp.claim(), null::int, 'antes de la hora no se entrega');
select pg_temp.wait(1, '0');
select is(pg_temp.claim(), 1, 'cumplida la hora se entrega');
select is((select not_before from public.orders), null::timestamptz, 'reclamar limpia not_before');
select pg_temp.expire(1);
select throws_ok($$select public.release_order(pg_temp.o(1), pg_temp.t(), 0)$$, 'KA002', null, 'reserva vencida');
select is(pg_temp.claim(), 1, 'vencida vuelve');
select is(public.release_order(pg_temp.o(1), pg_temp.t(), 86400), 'en_cola', 'espera máxima');
select pg_temp.wait(1, '-1 second');
select is(pg_temp.claim(), 1, 'una espera pasada no frena');

-- Devolver con efectos
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select pg_temp.ask(1, 1);
select public.resolve_approval(pg_temp.a(1), true);
select pg_temp.claim();
select public.use_approval(pg_temp.a(1), pg_temp.t(), repeat('a', 64));
select is(public.release_order(pg_temp.o(1), pg_temp.t(), 1800), 'por_revisar', 'con efectos hay que revisarla');
select results_eq($$select status, lease_until, not_before, effect_started from public.orders$$,
  $$values ('por_revisar'::text, null::timestamptz, null::timestamptz, true)$$, 'sin reserva ni espera');
select is(pg_temp.claim(), null::int, 'no vuelve sola');

-- Confirmar limpia la espera
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select public.release_order(pg_temp.o(1), pg_temp.t(), 1800);
reset role;
update public.orders set status = 'por_confirmar';
set local role authenticated;
select public.confirm_order(pg_temp.o(1));
select is((select not_before from public.orders), null::timestamptz, 'confirmar limpia not_before');

-- Cerrar se puede repetir solo si es idéntico
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select set_config('kairo.cierre', pg_temp.t()::text, true);
select public.finish_order(pg_temp.o(1), pg_temp.t(), 'hecha', 'listo');
select is(pg_temp.token(1), current_setting('kairo.cierre')::uuid, 'guarda la ficha del cierre');
select lives_ok($$select public.finish_order(pg_temp.o(1), pg_temp.t(), 'hecha', 'listo')$$, 'repetir idéntico');
select throws_ok(format('select public.finish_order(pg_temp.o(1), %s)', args), 'KA002', null, 'no vale repetir con ' || caso)
from (values
  ('otro estado', $$pg_temp.t(), 'fallida', 'listo'$$),
  ('otro resultado', $$pg_temp.t(), 'hecha', 'otro'$$),
  ('sin resultado', $$pg_temp.t(), 'hecha', null$$),
  ('otra ficha', $$gen_random_uuid(), 'hecha', 'listo'$$),
  ('sin ficha', $$null, 'hecha', 'listo'$$)
) as c(caso, args);
select throws_ok($$select closed_token from public.orders$$, '42501', null, 'la ficha de cierre no se lee');
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select public.finish_order(pg_temp.o(1), pg_temp.t(), 'fallida', null);
select lives_ok($$select public.finish_order(pg_temp.o(1), pg_temp.t(), 'fallida', null)$$, 'repetir sin resultado');

-- Reclamar limpia la ficha de cierre
select pg_temp.clean();
select pg_temp.mk(1);
reset role;
update public.orders set closed_token = gen_random_uuid();
set local role authenticated;
select pg_temp.claim();
select is(pg_temp.token(1), null::uuid, 'reclamar limpia closed_token');

-- Otro usuario no toca nada
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select pg_temp.login('b');
select throws_ok($$select public.release_order(pg_temp.o(1), pg_temp.t(), 0)$$, 'P0002', null, 'B no devuelve lo de A');
select throws_ok($$select public.finish_order(pg_temp.o(1), pg_temp.t(), 'hecha', null)$$, 'P0002', null, 'B no cierra lo de A');
select pg_temp.login('a');
select public.finish_order(pg_temp.o(1), pg_temp.t(), 'hecha', null);
select pg_temp.login('b');
select throws_ok($$select public.finish_order(pg_temp.o(1), pg_temp.t(), 'hecha', null)$$, 'P0002', null, 'B no repite el cierre de A');

-- Dos aprobaciones vigentes con el mismo contenido: solo vale la última.
select pg_temp.login('b');
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.approve(1, 1);
select pg_temp.login('a');
select pg_temp.mk(2);
select pg_temp.approve(2, 2);
select pg_temp.mk(1);
select pg_temp.approve(3, 1, 'b');
select pg_temp.approve(1, 1);
select pg_temp.claim();
select lives_ok($$select pg_temp.req(1, 1)$$, 'repetir la misma petición no la rechaza');
select is(pg_temp.ast(1), 'aprobada', 'sigue aprobada');
select pg_temp.req(4, 1);
select is(pg_temp.ast(1), 'rechazada', 'la anterior con el mismo contenido deja de valer');
select ok((select resolved_at = now() from public.approvals where id = pg_temp.a(1)), 'y queda resuelta');
select is(pg_temp.ast(4), 'pendiente', 'la nueva espera decisión');
select is(pg_temp.ast(3), 'aprobada', 'otro contenido no cambia');
select is(pg_temp.ast(2), 'aprobada', 'otra orden no cambia');
select is(pg_temp.ast(1, 'b'), 'aprobada', 'otro usuario no cambia');
reset role;

select * from finish();
rollback;
