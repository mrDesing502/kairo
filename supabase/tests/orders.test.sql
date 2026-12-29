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

-- Ids de prueba: el de la orden n y el de la aprobación n.
create function pg_temp.o(n int) returns uuid language sql as $$
  select ('10000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid
$$;
create function pg_temp.a(n int) returns uuid language sql as $$
  select ('20000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid
$$;
create function pg_temp.h(c text default 'a') returns text language sql as $$
  select repeat(c, 64)
$$;

create function pg_temp.mk(n int, needs text[] default '{claude}', age interval default '0') returns void language sql as $$
  select public.create_order(pg_temp.o(n), 'trabajo', 'pedido ' || n, null, needs, now() - age)
$$;

-- Reclama y recuerda la ficha. Devuelve el número de la orden, o null si no hay.
create function pg_temp.claim(dev text default 'pc', caps text[] default '{claude,n8n,vault}') returns int
language plpgsql as $$
declare r public.orders;
begin
  select * into r from public.claim_order(dev, caps);
  if r.id is null then return null; end if;
  perform set_config('kairo.ficha', r.claim_token::text, true);
  return right(r.id::text, 12)::int;
end $$;

create function pg_temp.t() returns uuid language sql as $$
  select current_setting('kairo.ficha')::uuid
$$;

create function pg_temp.ask(ap int, ord int, hash text default pg_temp.h()) returns void language sql as $$
  select public.request_approval(pg_temp.a(ap), pg_temp.o(ord), pg_temp.t(), 'correo-enviar', '{"para": "x@y.z"}', hash)
$$;

-- Las columnas visibles: claim_token no se puede leer.
create function pg_temp.st(n int) returns text language sql as $$
  select status from public.orders where id = pg_temp.o(n)
$$;
create function pg_temp.ast(n int) returns text language sql as $$
  select status from public.approvals where id = pg_temp.a(n)
$$;

-- Lo que solo puede hacer la base: vencer una reserva y borrar entre escenarios.
create function pg_temp.expire(n int) returns void language sql security definer as $$
  update public.orders set lease_until = now() - interval '1 second' where id = pg_temp.o(n)
$$;
create function pg_temp.lease(n int, d interval) returns void language sql security definer as $$
  update public.orders set lease_until = now() + d where id = pg_temp.o(n)
$$;
create function pg_temp.age(n int, d interval) returns void language sql security definer as $$
  update public.orders set queued_at = now() - d, created_at = now() - d where id = pg_temp.o(n)
$$;
create function pg_temp.clean() returns void language sql security definer as $$
  delete from public.orders
$$;

-- Estructura y permisos
select has_table('public', 'orders', 'existe orders');
select has_table('public', 'approvals', 'existe approvals');
select col_is_pk('public', 'orders', array['user_id', 'id'], 'clave de orders');
select col_is_pk('public', 'approvals', array['user_id', 'id'], 'clave de approvals');
select fk_ok('public', 'approvals', array['user_id', 'order_id'], 'public', 'orders', array['user_id', 'id'],
  'approvals referencia la orden del mismo usuario');
select ok((select relrowsecurity from pg_class where oid = 'public.orders'::regclass), 'RLS en orders');
select ok((select relrowsecurity from pg_class where oid = 'public.approvals'::regclass), 'RLS en approvals');
select policies_are('public', 'orders', array['orders_select_own'], 'orders: solo lectura');
select policies_are('public', 'approvals', array['approvals_select_own'], 'approvals: solo lectura');
select table_privs_are('public', 'orders', 'authenticated', array[]::text[], 'orders sin permiso de tabla completa');
select table_privs_are('public', 'approvals', 'authenticated', array['SELECT'], 'approvals solo lectura');
select table_privs_are('public', 'orders', 'anon', array[]::text[], 'anon sin orders');
select table_privs_are('public', 'approvals', 'anon', array[]::text[], 'anon sin approvals');
select ok(not has_column_privilege('authenticated', 'public.orders', 'claim_token', 'select'), 'la ficha no se lee');
select ok(not has_any_column_privilege('anon', 'public.orders', 'select'), 'anon sin columnas');
select ok(has_column_privilege('authenticated', 'public.orders', 'status', 'select'), 'el estado sí se lee');

create temp table fn (sig text);
insert into fn values
  ('public.create_order(uuid,text,text,text,text[],timestamptz,text)'),
  ('public.claim_order(text,text[])'),
  ('public.confirm_order(uuid)'),
  ('public.cancel_order(uuid)'),
  ('public.renew_order(uuid,uuid)'),
  ('public.request_approval(uuid,uuid,uuid,text,jsonb,text)'),
  ('public.resolve_approval(uuid,boolean,text)'),
  ('public.use_approval(uuid,uuid,text)'),
  ('public.finish_order(uuid,uuid,text,text)');
select ok(not has_function_privilege('anon', sig, 'execute'), 'anon sin ' || sig) from fn;
select ok(has_function_privilege('authenticated', sig, 'execute'), 'authenticated con ' || sig) from fn;
select ok((select prosecdef and proconfig = array['search_path=""'] from pg_proc where oid = to_regprocedure(sig)),
  'definer y search_path vacío: ' || sig) from fn;
select ok(not has_function_privilege(r, 'public.requeue_expired(uuid)', 'execute'), 'requeue_expired sin grant: ' || r)
from unnest(array['anon', 'authenticated', 'service_role']) as r;
select is((select proconfig from pg_proc where oid = to_regprocedure('public.requeue_expired(uuid)')),
  array['search_path=""'], 'requeue_expired con search_path vacío');

-- anon no ejecuta nada
set local role anon;
select throws_ok($$select public.create_order(gen_random_uuid(), 'trabajo', 'x', null, '{}', now())$$, '42501', null, 'anon: create');
select throws_ok($$select * from public.claim_order('pc', '{}')$$, '42501', null, 'anon: claim');
select throws_ok($$select public.confirm_order(gen_random_uuid())$$, '42501', null, 'anon: confirm');
select throws_ok($$select public.cancel_order(gen_random_uuid())$$, '42501', null, 'anon: cancel');
select throws_ok($$select public.renew_order(gen_random_uuid(), gen_random_uuid())$$, '42501', null, 'anon: renew');
select throws_ok($$select public.request_approval(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'a', '{}', '')$$, '42501', null, 'anon: request');
select throws_ok($$select public.resolve_approval(gen_random_uuid(), true)$$, '42501', null, 'anon: resolve');
select throws_ok($$select public.use_approval(gen_random_uuid(), gen_random_uuid(), '')$$, '42501', null, 'anon: use');
select throws_ok($$select public.finish_order(gen_random_uuid(), gen_random_uuid(), 'hecha', null)$$, '42501', null, 'anon: finish');
select throws_ok($$select id from public.orders$$, '42501', null, 'anon no lee orders');
select throws_ok($$select id from public.approvals$$, '42501', null, 'anon no lee approvals');
reset role;

set local role authenticated;
select pg_temp.login(null);
select throws_ok($$select pg_temp.mk(1)$$, '42501', 'Sin sesión', 'sin sesión no crea');
select throws_ok($$select pg_temp.claim()$$, '42501', 'Sin sesión', 'sin sesión no reclama');
select pg_temp.login('a');

-- Crear: validación y repetición
select throws_ok(format('select public.create_order(%s)', args), '22023', null, 'rechaza ' || caso)
from (values
  ('sin id', $$null, 'trabajo', 'x', null, '{}', now()$$),
  ('tipo desconocido', $$pg_temp.o(90), 'otro', 'x', null, '{}', now()$$),
  ('pedido vacío', $$pg_temp.o(90), 'trabajo', E'  \n\t ', null, '{}', now()$$),
  ('pedido enorme', $$pg_temp.o(90), 'trabajo', repeat('x', 4001), null, '{}', now()$$),
  ('proyecto vacío', $$pg_temp.o(90), 'trabajo', 'x', '', '{}', now()$$),
  ('proyecto enorme', $$pg_temp.o(90), 'trabajo', 'x', repeat('x', 201), '{}', now()$$),
  ('capacidades null', $$pg_temp.o(90), 'trabajo', 'x', null, null, now()$$),
  ('capacidad desconocida', $$pg_temp.o(90), 'trabajo', 'x', null, '{root}', now()$$),
  ('capacidad null', $$pg_temp.o(90), 'trabajo', 'x', null, array[null]::text[], now()$$),
  ('capacidad repetida', $$pg_temp.o(90), 'trabajo', 'x', null, '{claude,claude}', now()$$),
  ('sin fecha', $$pg_temp.o(90), 'trabajo', 'x', null, '{}', null$$),
  ('fecha infinita', $$pg_temp.o(90), 'trabajo', 'x', null, '{}', '-infinity'$$)
) as c(caso, args);
select lives_ok($$select pg_temp.mk(1)$$, 'crea');
select lives_ok($$select public.create_order(pg_temp.o(1), 'correo', 'otro texto', 'p', '{n8n}', now())$$, 'repetir no falla');
select results_eq($$select type, request, needs, status, effect_started from public.orders$$,
  $$values ('trabajo'::text, 'pedido 1'::text, '{claude}'::text[], 'en_cola'::text, false)$$,
  'una sola orden y gana la primera');
select lives_ok($$select pg_temp.mk(2, age => interval '-1 day')$$, 'fecha futura del equipo');
select is((select created_at from public.orders where id = pg_temp.o(2)), now(), 'created_at no supera now()');

-- Dos reclamos, una sola ejecución; capacidades y orden de antigüedad
select pg_temp.clean();
select pg_temp.mk(2, '{claude}', '1 minute');
select pg_temp.mk(1, '{claude,n8n}', '2 minutes');
select is(pg_temp.claim('pc', '{n8n}'), null::int, 'sin la capacidad no la recibe');
select is(pg_temp.claim('mac', '{claude}'), 2, 'recibe la que puede hacer');
select is(pg_temp.claim('pc', '{claude}'), null::int, 'lo ya reclamado no se entrega otra vez');
select is(pg_temp.claim('pc'), 1, 'la otra queda para quien pueda');
select is(pg_temp.claim('mac'), null::int, 'dos reclamos dan una sola ejecución');
select results_eq($$select claimed_by, status, lease_until from public.orders where id = pg_temp.o(1)$$,
  $$values ('pc'::text, 'en_curso'::text, now() + interval '2 minutes')$$, 'reserva de 2 minutos');
select throws_ok($$select claim_token from public.orders$$, '42501', null, 'la ficha no se puede leer');
select throws_ok($$select * from public.orders$$, '42501', null, 'ni con select *');
select throws_ok($$select pg_temp.claim('nevera')$$, '22023', null, 'equipo desconocido');
select throws_ok($$select pg_temp.claim('pc', '{root}')$$, '22023', null, 'capacidad desconocida al reclamar');
select pg_temp.clean();
select pg_temp.mk(1, '{claude}', '1 minute');
select pg_temp.mk(2, '{claude}', '2 minutes');
select is(pg_temp.claim(), 2, 'primero la más antigua');

-- Reserva: ficha, renovación y vencimiento
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim('pc');
select set_config('kairo.vieja', pg_temp.t()::text, true);
select pg_temp.expire(1);
select throws_ok($$select public.renew_order(pg_temp.o(1), pg_temp.t())$$, 'KA002', null, 'no renueva una reserva vencida');
select is(pg_temp.claim('pc'), 1, 'vencida sin efectos vuelve a la cola');
select isnt(pg_temp.t()::text, current_setting('kairo.vieja'), 'cada reserva tiene otra ficha');
select throws_ok(format('select %s', q), 'KA002', null, 'ficha vieja del mismo equipo: ' || caso)
from (values
  ('renew', $$public.renew_order(pg_temp.o(1), current_setting('kairo.vieja')::uuid)$$),
  ('request', $$public.request_approval(pg_temp.a(1), pg_temp.o(1), current_setting('kairo.vieja')::uuid, 'a', '{}', pg_temp.h())$$),
  ('finish', $$public.finish_order(pg_temp.o(1), current_setting('kairo.vieja')::uuid, 'hecha', 'x')$$),
  ('sin ficha', $$public.renew_order(pg_temp.o(1), null)$$)
) as c(caso, q);
select lives_ok($$select public.renew_order(pg_temp.o(1), pg_temp.t())$$, 'la ficha vigente renueva');

-- Más de 24 horas
select pg_temp.clean();
select pg_temp.mk(1, '{claude}', '25 hours');
select pg_temp.mk(2, '{claude}', '23 hours');
select is(pg_temp.claim(), 2, 'salta la vieja y sigue buscando');
select is(pg_temp.st(1), 'por_confirmar', 'una de 25 horas pide confirmación');
select lives_ok($$select public.confirm_order(pg_temp.o(1))$$, 'confirmar');
select is(pg_temp.st(1), 'en_cola', 'vuelve a la cola');
select is(pg_temp.claim(), 1, 'no se vuelve a preguntar tras confirmar');
select throws_ok($$select public.confirm_order(pg_temp.o(1))$$, 'KA001', null, 'no se confirma lo que está en curso');
select throws_ok($$select public.confirm_order(pg_temp.o(99))$$, 'P0002', null, 'orden inexistente');

-- Aprobaciones
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select throws_ok(format('select public.request_approval(pg_temp.a(1), pg_temp.o(1), pg_temp.t(), %s)', args), '22023', null, 'rechaza ' || caso)
from (values
  ('acción vacía', $$'', '{}', pg_temp.h()$$),
  ('acción enorme', $$repeat('x', 201), '{}', pg_temp.h()$$),
  ('sin contenido', $$'a', null, pg_temp.h()$$),
  ('contenido enorme', $$'a', to_jsonb(repeat('x', 600000)), pg_temp.h()$$),
  ('hash mal formado', $$'a', '{}', 'abc'$$),
  ('sin hash', $$'a', '{}', null$$)
) as c(caso, args);
select lives_ok($$select pg_temp.ask(1, 1)$$, 'pide aprobación');
select results_eq($$select status, claimed_by, lease_until from public.orders$$,
  $$values ('espera_aprobacion'::text, null::text, null::timestamptz)$$, 'suelta la reserva');
select lives_ok($$select pg_temp.ask(1, 1)$$, 'repetir la petición no falla');
select is((select count(*) from public.approvals), 1::bigint, 'una sola aprobación');
select throws_ok($$select pg_temp.ask(1, 1, pg_temp.h('b'))$$, 'KA003', null, 'el contenido es inmutable');
select throws_ok($$select public.renew_order(pg_temp.o(1), pg_temp.t())$$, 'KA002', null, 'sin reserva no renueva');
select is(pg_temp.claim(), null::int, 'esperando aprobación no se reclama');
select throws_ok($$update public.approvals set preview = '{}'$$, '42501', null, 'sin update directo');

select pg_temp.age(1, interval '30 hours');
select lives_ok($$select public.resolve_approval(pg_temp.a(1), true)$$, 'aprobar');
select is(pg_temp.ast(1), 'aprobada', 'queda aprobada');
select is(pg_temp.st(1), 'en_cola', 'la orden vuelve a la cola');
select throws_ok($$select public.resolve_approval(pg_temp.a(1), false)$$, 'KA003', null, 'solo desde pendiente');
select throws_ok($$select public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h())$$, 'KA002', null, 'usar exige reserva');
select set_config('kairo.vieja', pg_temp.t()::text, true);
select is(pg_temp.claim(), 1, 'no se vuelve a preguntar tras aprobar');
select throws_ok($$select public.use_approval(pg_temp.a(1), current_setting('kairo.vieja')::uuid, pg_temp.h())$$,
  'KA002', null, 'usar con ficha vieja falla');
select throws_ok($$select public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h('b'))$$, 'KA003', null, 'con otro hash falla');
select throws_ok($$select public.use_approval(pg_temp.a(1), pg_temp.t(), null)$$, 'KA003', null, 'sin hash falla');
select is((select effect_started from public.orders), false, 'los intentos fallidos no marcan efectos');
select lives_ok($$select public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h())$$, 'usar');
select is(pg_temp.ast(1), 'usada', 'queda usada');
select is((select effect_started from public.orders), true, 'marca effect_started');
select throws_ok($$select public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h())$$, 'KA003', null, 'una usada falla');

-- Vencida con efectos
select pg_temp.expire(1);
select is(pg_temp.claim(), null::int, 'con efectos no vuelve sola');
select is(pg_temp.st(1), 'por_revisar', 'pasa a por_revisar');
select lives_ok($$select public.confirm_order(pg_temp.o(1))$$, 'reintento consciente');
select results_eq($$select status, effect_started from public.orders$$,
  $$values ('en_cola'::text, false)$$, 'reinicia effect_started');
select is(pg_temp.claim(), 1, 'se reclama de nuevo');
select throws_ok($$select public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h())$$, 'KA003', null, 'la usada sigue usada');

-- Aprobación de otra orden
select pg_temp.clean();
select pg_temp.mk(1, '{claude}', '2 minutes');
select pg_temp.mk(2, '{claude}', '1 minute');
select pg_temp.claim();
select pg_temp.ask(1, 1);
select public.resolve_approval(pg_temp.a(1), true);
select pg_temp.age(1, interval '0');
select pg_temp.age(2, interval '1 minute');
select is(pg_temp.claim(), 2, 'reclama la otra');
select throws_ok($$select public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h())$$,
  'KA002', null, 'no se usa la aprobación de una orden no reservada');

-- Rechazo
select pg_temp.ask(2, 2);
select lives_ok($$select public.resolve_approval(pg_temp.a(2), false)$$, 'rechazar');
select is(pg_temp.ast(2), 'rechazada', 'queda rechazada');
select results_eq($$select status, result ~ 'rechaz' from public.orders where id = pg_temp.o(2)$$,
  $$values ('cancelada'::text, true)$$, 'la orden queda cancelada y lo dice');
select is(pg_temp.claim(), 1, 'queda la primera');
select throws_ok($$select public.use_approval(pg_temp.a(2), pg_temp.t(), pg_temp.h())$$, 'KA002', null, 'rechazada: sin reserva');

-- Cancelar
select public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h());
select pg_temp.ask(3, 1);
select is((select public.cancel_order(pg_temp.o(1))::text), 'true', 'cancelar esperando aprobación devuelve que hubo efectos');
select results_eq($$select status, effect_started from public.orders where id = pg_temp.o(1)$$,
  $$values ('cancelada'::text, true)$$, 'conserva effect_started');
select is(pg_temp.ast(3), 'rechazada', 'rechaza la pendiente');
select is(pg_temp.ast(1), 'usada', 'la usada no cambia');
select throws_ok($$select public.cancel_order(pg_temp.o(1))$$, 'KA001', null, 'una final no se cancela');

select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select pg_temp.ask(1, 1);
select public.resolve_approval(pg_temp.a(1), true);
select pg_temp.claim();
select is((select public.cancel_order(pg_temp.o(1))::text), 'false', 'cancelar en curso devuelve que no hubo efectos');
select is(pg_temp.ast(1), 'rechazada', 'rechaza la aprobada sin usar');
select throws_ok($$select public.renew_order(pg_temp.o(1), pg_temp.t())$$, 'KA002', null, 'anula la reserva');
select throws_ok($$select public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h())$$, 'KA002', null, 'ya no se puede usar');

-- Terminar
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select throws_ok($$select public.finish_order(pg_temp.o(1), pg_temp.t(), 'cancelada', 'x')$$, '22023', null, 'solo hecha o fallida');
select throws_ok($$select public.finish_order(pg_temp.o(1), pg_temp.t(), 'hecha', repeat('x', 20001))$$, '22023', null, 'resultado enorme');
select lives_ok($$select public.finish_order(pg_temp.o(1), pg_temp.t(), 'hecha', 'listo')$$, 'terminar');
select results_eq($$select status, result, lease_until from public.orders$$,
  $$values ('hecha'::text, 'listo'::text, null::timestamptz)$$, 'guarda el resultado y cierra');
select throws_ok($$select public.finish_order(pg_temp.o(1), pg_temp.t(), 'fallida', 'x')$$, 'KA002', null, 'no se termina dos veces');
select throws_ok($$select public.confirm_order(pg_temp.o(1))$$, 'KA001', null, 'una hecha no se confirma');

-- Confirmar una por_confirmar no borra que ya hubo efectos
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select pg_temp.ask(1, 1);
select public.resolve_approval(pg_temp.a(1), true);
select pg_temp.claim();
select public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h());
select pg_temp.ask(2, 1);
select public.resolve_approval(pg_temp.a(2), true);
select pg_temp.age(1, interval '25 hours');
select is(pg_temp.claim(), null::int, 'con efectos y 25 horas no se entrega');
select is(pg_temp.st(1), 'por_confirmar', 'pide confirmación');
select public.confirm_order(pg_temp.o(1));
select is((select effect_started from public.orders), true, 'confirmar una por_confirmar conserva effect_started');
select is(pg_temp.claim(), 1, 'se reclama tras confirmar');
select pg_temp.expire(1);
select is(pg_temp.claim(), null::int, 'al vencer no vuelve sola');
select is(pg_temp.st(1), 'por_revisar', 'al vencer la reserva siguiente pasa a por_revisar');

-- Repetir una petición ya cerrada
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select pg_temp.ask(1, 1);
select public.resolve_approval(pg_temp.a(1), true);
select lives_ok($$select pg_temp.ask(1, 1)$$, 'repetir una aprobada no hace nada');
select pg_temp.claim();
select public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h());
select throws_ok($$select pg_temp.ask(1, 1)$$, 'KA003', null, 'repetir una usada falla');
select pg_temp.ask(2, 1);
select public.resolve_approval(pg_temp.a(2), false);
select throws_ok($$select pg_temp.ask(2, 1)$$, 'KA003', null, 'repetir una rechazada falla');

-- Usar una aprobación renueva la reserva
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select pg_temp.ask(1, 1);
select public.resolve_approval(pg_temp.a(1), true);
select pg_temp.claim();
select pg_temp.lease(1, interval '5 seconds');
select public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h());
select is((select lease_until from public.orders), now() + interval '2 minutes', 'usar extiende la reserva 2 minutos');

-- Otro usuario no ve ni toca nada
select pg_temp.clean();
select pg_temp.mk(1);
select pg_temp.claim();
select pg_temp.ask(1, 1);
select pg_temp.login('b');
select is_empty($$select id from public.orders$$, 'B no lee las órdenes de A');
select is_empty($$select id from public.approvals$$, 'B no lee las aprobaciones de A');
select is(pg_temp.claim(), null::int, 'B no reclama lo de A');
select throws_ok(format('select %s', q), 'P0002', null, 'B no toca: ' || caso)
from (values
  ('confirm', $$public.confirm_order(pg_temp.o(1))$$),
  ('cancel', $$public.cancel_order(pg_temp.o(1))$$),
  ('renew', $$public.renew_order(pg_temp.o(1), pg_temp.t())$$),
  ('finish', $$public.finish_order(pg_temp.o(1), pg_temp.t(), 'hecha', 'x')$$),
  ('request', $$public.request_approval(pg_temp.a(2), pg_temp.o(1), pg_temp.t(), 'a', '{}', pg_temp.h())$$),
  ('resolve', $$public.resolve_approval(pg_temp.a(1), true)$$),
  ('use', $$public.use_approval(pg_temp.a(1), pg_temp.t(), pg_temp.h())$$)
) as c(caso, q);
select lives_ok($$select pg_temp.mk(1)$$, 'B puede usar el mismo id para lo suyo');
select pg_temp.login('a');
select is(pg_temp.st(1), 'espera_aprobacion', 'lo de A sigue igual');
select throws_ok($$insert into public.orders (user_id, id) values (auth.uid(), gen_random_uuid())$$, '42501', null, 'sin insert directo');
select throws_ok($$update public.orders set status = 'hecha'$$, '42501', null, 'sin update directo');
select throws_ok($$delete from public.orders$$, '42501', null, 'sin delete directo');
reset role;

delete from auth.users where id = '00000000-0000-0000-0000-00000000000a';
select is((select count(*) from public.orders), 1::bigint, 'borrar el usuario borra sus órdenes');
select is((select count(*) from public.approvals), 0::bigint, 'y sus aprobaciones');

select * from finish();
rollback;
