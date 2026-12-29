begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
set local check_function_bodies = off;

select no_plan();

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000000a', 'a@kairo.test'),
  ('00000000-0000-0000-0000-00000000000b', 'b@kairo.test');

create function pg_temp.login(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', '00000000-0000-0000-0000-00000000000' || p_user, 'role', 'authenticated')::text, true)
$$;
create function pg_temp.o(n int) returns uuid language sql as $$
  select ('10000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid
$$;
create function pg_temp.a(n int) returns uuid language sql as $$
  select ('20000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid
$$;
create function pg_temp.proof(c text default 'b') returns text language sql as $$
  select repeat(c, 64)
$$;
-- Una orden reclamada con su aprobación pendiente.
create function pg_temp.pending(n int) returns void language plpgsql as $$
declare r public.orders;
begin
  perform public.create_order(pg_temp.o(n), 'trabajo', 'pedido', null, '{claude}', now());
  select * into r from public.claim_order('pc', '{claude}');
  perform public.request_approval(pg_temp.a(n), r.id, r.claim_token, 'ejecutar-comando', '{}', repeat('a', 64));
end $$;

select has_column('public', 'approvals', 'proof', 'approvals guarda la prueba');
select col_type_is('public', 'approvals', 'proof', 'text', 'como texto');
select col_is_null('public', 'approvals', 'proof', 'opcional');
select is(
  (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'resolve_approval'),
  1::bigint, 'una sola función resolve_approval, sin sobrecargas');
select ok(
  (select prosecdef and proconfig @> array['search_path=""'] from pg_proc where oid = 'public.resolve_approval(uuid,boolean,text)'::regprocedure),
  'security definer y search_path vacío');
select ok(not has_function_privilege('anon', 'public.resolve_approval(uuid,boolean,text)', 'execute'), 'anon no la ejecuta');
select ok(has_function_privilege('authenticated', 'public.resolve_approval(uuid,boolean,text)', 'execute'), 'con sesión sí');

set local role authenticated;
select pg_temp.login('a');
select pg_temp.pending(1);
select pg_temp.pending(2);
select pg_temp.pending(3);

select throws_ok(format($$select public.resolve_approval(pg_temp.a(1), true, %L)$$, bad), '22023', null, 'prueba inválida: ' || caso)
from (values ('corta', repeat('b', 63)), ('larga', repeat('b', 65)), ('mayúsculas', repeat('B', 64)), ('no hexadecimal', repeat('g', 64))) as c(caso, bad);
select is((select status from public.approvals where id = pg_temp.a(1)), 'pendiente', 'y sigue pendiente');

select pg_temp.login('b');
select is_empty($$select proof from public.approvals$$, 'B no lee nada de las aprobaciones de A');
select throws_ok($$select public.resolve_approval(pg_temp.a(1), true, pg_temp.proof())$$, 'P0002', null, 'B no escribe una prueba en lo de A');

select pg_temp.login('a');
select throws_ok($$update public.approvals set proof = repeat('c', 64)$$, '42501', null, 'sin escribirla directamente');
select lives_ok($$select public.resolve_approval(pg_temp.a(1), true, pg_temp.proof())$$, 'aprobar con prueba');
select is((select proof from public.approvals where id = pg_temp.a(1)), repeat('b', 64), 'queda guardada');
select throws_ok($$select public.resolve_approval(pg_temp.a(1), true, pg_temp.proof('c'))$$, 'KA003', null, 'no se cambia después');
select is((select proof from public.approvals where id = pg_temp.a(1)), repeat('b', 64), 'sigue la primera');
select lives_ok($$select public.resolve_approval(pg_temp.a(2), true)$$, 'aprobar sin prueba, como antes');
select is((select proof from public.approvals where id = pg_temp.a(2)), null, 'sin prueba');
select lives_ok($$select public.resolve_approval(pg_temp.a(3), false, pg_temp.proof())$$, 'rechazar');
select is((select proof from public.approvals where id = pg_temp.a(3)), null, 'un rechazo no guarda prueba');

select * from finish();
rollback;
