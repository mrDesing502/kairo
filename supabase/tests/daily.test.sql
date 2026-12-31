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

-- La fecha del servidor, en UTC.
create function pg_temp.hoy() returns date language sql as $$
  select (now() at time zone 'utc')::date
$$;

select has_table('public', 'daily_claims', 'existe la tabla daily_claims');
select col_is_pk('public', 'daily_claims', array['user_id', 'day'], 'clave (user_id, day)');
select ok((select relrowsecurity from pg_class where oid = 'public.daily_claims'::regclass), 'tiene RLS');
select ok((select prosecdef from pg_proc where oid = 'public.claim_daily(date,text)'::regprocedure), 'claim_daily es security definer');
select ok(not has_function_privilege('anon', 'public.claim_daily(date,text)', 'execute'), 'anon no la ejecuta');
select ok(not has_table_privilege('anon', 'public.daily_claims', 'select'), 'anon no lee la tabla');
select ok(not has_table_privilege('authenticated', 'public.daily_claims', 'insert'), 'no se inserta directo');
select ok(not has_table_privilege('authenticated', 'public.daily_claims', 'update'), 'no se edita directo');
select ok(not has_table_privilege('authenticated', 'public.daily_claims', 'delete'), 'no se borra directo');

select pg_temp.login('a');
set local role authenticated;

select is(public.claim_daily(pg_temp.hoy(), 'pc'), true, 'el primer equipo gana el día');
select is(public.claim_daily(pg_temp.hoy(), 'telefono'), false, 'el segundo no');
select is(public.claim_daily(pg_temp.hoy(), 'pc'), true, 'repetir no cambia el resultado del dueño');
select is(public.claim_daily(pg_temp.hoy(), 'telefono'), false, 'ni el del otro');
select is(public.claim_daily(pg_temp.hoy() + 1, 'telefono'), true, 'cada día es un reclamo nuevo');
select throws_ok($$select public.claim_daily(pg_temp.hoy(), 'reloj')$$, '22023', null, 'equipo inválido');
select throws_ok($$select public.claim_daily(pg_temp.hoy(), null)$$, '22023', null, 'equipo nulo');
select throws_ok($$select public.claim_daily(null, 'pc')$$, '22023', null, 'día nulo');
select is(public.claim_daily(pg_temp.hoy() - 1, 'pc'), true, 'ayer vale: el equipo puede ir por detrás de UTC');
select throws_ok($$select public.claim_daily(pg_temp.hoy() - 2, 'pc')$$, '22023', null, 'anteayer no');
select throws_ok($$select public.claim_daily(pg_temp.hoy() + 2, 'pc')$$, '22023', null, 'pasado mañana no');
select is((select count(*)::int from public.daily_claims), 3, 'cada usuario lee sus reclamos');

reset role;
select pg_temp.login('b');
set local role authenticated;
select is((select count(*)::int from public.daily_claims), 0, 'otro usuario no ve nada');
select is(public.claim_daily(pg_temp.hoy(), 'telefono'), true, 'y tiene su propio día');

reset role;
select pg_temp.login(null);
set local role authenticated;
select throws_ok($$select public.claim_daily(pg_temp.hoy(), 'pc')$$, '42501', null, 'sin sesión no reclama');

reset role;
set local role anon;
select throws_ok($$select public.claim_daily(pg_temp.hoy(), 'pc')$$, '42501', null, 'anon no reclama');

-- Aceptar tarde una sugerencia: los valores fijos llevan el sello mínimo y no pisan la tarea completada.
reset role;
select pg_temp.login('a');
set local role authenticated;

create function pg_temp.accept(p_fields jsonb, p_stamps jsonb) returns void language sql as $$
  select public.push_records(jsonb_build_array(jsonb_build_object(
    'kind', 'task', 'id', 'task:sug:1', 'createdAt', '2026-12-28T10:00:00.000Z', 'fields', p_fields, 'stamps', p_stamps)))
$$;

select pg_temp.accept(
  '{"status": "hecha", "title": "uno"}',
  '{"status": "000001700000000-000002-pc", "title": "000001700000000-000001-pc"}');
select lives_ok($$select pg_temp.accept(
  '{"status": "pendiente", "title": "uno"}',
  '{"status": "000000000000000-000000-0", "title": "000001800000000-000000-telefono"}')$$,
  'el sello mínimo es válido');
select is((select fields ->> 'status' from public.records where id = 'task:sug:1'), 'hecha', 'sigue completada');

select * from finish();
rollback;
