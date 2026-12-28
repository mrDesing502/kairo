-- Primer equipo del día: el que se lleva el saludo completo.

create table public.daily_claims (
  user_id uuid not null references auth.users (id) on delete cascade,
  day date not null,
  device text not null check (device in ('pc', 'mac', 'telefono')),
  claimed_at timestamptz not null default now(),
  primary key (user_id, day)
);

alter table public.daily_claims enable row level security;

create policy daily_claims_select_own on public.daily_claims
  for select to authenticated
  using ((select auth.uid()) = user_id);

revoke all on table public.daily_claims from public, anon, authenticated;
grant select on table public.daily_claims to authenticated;

-- Devuelve si el equipo es el dueño del día, no si acaba de ganarlo: repetirla tras perder
-- la respuesta no cambia el resultado. security definer: es la única vía de escritura.
create function public.claim_daily(p_day date, p_device text) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then
    raise exception 'Sin sesión' using errcode = '42501';
  end if;
  if p_day is null or (p_device in ('pc', 'mac', 'telefono')) is not true then
    raise exception 'Día o equipo inválido' using errcode = '22023';
  end if;

  insert into public.daily_claims (user_id, day, device)
  values (v_user, p_day, p_device)
  on conflict (user_id, day) do nothing;

  return (select device = p_device from public.daily_claims where user_id = v_user and day = p_day);
end;
$$;

revoke all on function public.claim_daily(date, text) from public, anon, authenticated;
grant execute on function public.claim_daily(date, text) to authenticated;
