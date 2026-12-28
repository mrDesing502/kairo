-- Cola de órdenes y aprobaciones. No se fusiona: se reclama, y Postgres decide quién la toma.
-- Todo tiempo de reserva y caducidad usa el reloj de la base.
-- Orden de bloqueo en todas las funciones: primero la orden y después sus aprobaciones.
--
-- Errores propios: KA001 el estado no lo permite, KA002 la reserva no es tuya o venció,
-- KA003 la aprobación no vale. Además: 42501 sin sesión, 22023 entrada inválida, P0002 no existe.

create table public.orders (
  user_id uuid not null references auth.users (id) on delete cascade,
  id uuid not null,
  type text not null check (type in ('trabajo', 'documento', 'correo', 'evento')),
  request text not null,
  project text,
  needs text[] not null,
  status text not null default 'en_cola' check (status in (
    'en_cola', 'por_confirmar', 'en_curso', 'espera_aprobacion', 'por_revisar', 'hecha', 'fallida', 'cancelada')),
  claimed_by text,
  claim_token uuid,
  lease_until timestamptz,
  effect_started boolean not null default false,
  result text,
  created_at timestamptz not null,
  -- La fecha más reciente entre creación, confirmación y aprobación resuelta: de aquí salen las 24 horas.
  queued_at timestamptz not null,
  primary key (user_id, id)
);
create index orders_by_status on public.orders (user_id, status, created_at);

create table public.approvals (
  user_id uuid not null,
  id uuid not null,
  order_id uuid not null,
  action text not null,
  preview jsonb not null,
  payload_hash text not null,
  status text not null default 'pendiente' check (status in ('pendiente', 'aprobada', 'rechazada', 'usada')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  primary key (user_id, id),
  foreign key (user_id, order_id) references public.orders (user_id, id) on delete cascade
);
create index approvals_by_order on public.approvals (user_id, order_id);

alter table public.orders enable row level security;
alter table public.approvals enable row level security;

create policy orders_select_own on public.orders
  for select to authenticated
  using ((select auth.uid()) = user_id);
create policy approvals_select_own on public.approvals
  for select to authenticated
  using ((select auth.uid()) = user_id);

revoke all on table public.orders, public.approvals from public, anon, authenticated;
-- Por columnas: la ficha de reserva (claim_token) no se puede leer.
grant select (user_id, id, type, request, project, needs, status, claimed_by, lease_until, effect_started,
  result, created_at, queued_at) on public.orders to authenticated;
grant select on table public.approvals to authenticated;

-- Interna: la llama claim_order. Sin efectos vuelve a la cola; con efectos hay que revisarla.
create function public.requeue_expired(p_user uuid) returns void
language sql
set search_path = ''
as $$
  update public.orders
  set status = case when effect_started then 'por_revisar' else 'en_cola' end,
      claimed_by = case when effect_started then claimed_by end,
      claim_token = null,
      lease_until = null
  where user_id = p_user and id in (
    select o.id from public.orders as o
    where o.user_id = p_user and o.status = 'en_curso' and o.lease_until <= now()
    for update skip locked);
$$;

-- Repetir el mismo id no duplica ni modifica: gana la primera.
create function public.create_order(
  p_id uuid, p_type text, p_request text, p_project text, p_needs text[], p_created_at timestamptz
) returns void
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
  if p_id is null or p_created_at is null or not isfinite(p_created_at)
    or (p_type in ('trabajo', 'documento', 'correo', 'evento')) is not true then
    raise exception 'Orden inválida' using errcode = '22023';
  end if;
  if (length(p_request) <= 4000 and p_request ~ '\S') is not true then
    raise exception 'El pedido debe tener entre 1 y 4000 caracteres' using errcode = '22023';
  end if;
  if p_project is not null and (length(p_project) <= 200 and p_project ~ '\S') is not true then
    raise exception 'El proyecto debe tener entre 1 y 200 caracteres' using errcode = '22023';
  end if;
  if (p_needs <@ array['claude', 'n8n', 'vault']) is not true
    or cardinality(p_needs) <> (select count(distinct n) from unnest(p_needs) as n) then
    raise exception 'Capacidades inválidas' using errcode = '22023';
  end if;

  insert into public.orders (user_id, id, type, request, project, needs, created_at, queued_at)
  values (v_user, p_id, p_type, p_request, p_project, p_needs,
    least(p_created_at, now()), least(p_created_at, now()))
  on conflict (user_id, id) do nothing;
end;
$$;

-- Devuelve cero o una fila, con la ficha de reserva que piden las demás funciones.
create function public.claim_order(p_device text, p_capabilities text[]) returns setof public.orders
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
begin
  if v_user is null then
    raise exception 'Sin sesión' using errcode = '42501';
  end if;
  if (p_device in ('pc', 'mac', 'telefono')) is not true
    or (p_capabilities <@ array['claude', 'n8n', 'vault']) is not true then
    raise exception 'Equipo o capacidades inválidos' using errcode = '22023';
  end if;

  perform public.requeue_expired(v_user);

  loop
    select * into v_order from public.orders
    where user_id = v_user and status = 'en_cola' and needs <@ p_capabilities
    order by created_at, id
    limit 1
    for update skip locked;
    exit when not found;

    if v_order.queued_at < now() - interval '24 hours' then
      update public.orders set status = 'por_confirmar' where user_id = v_user and id = v_order.id;
      continue;
    end if;

    return query
      update public.orders
      set status = 'en_curso', claimed_by = p_device, claim_token = gen_random_uuid(),
          lease_until = now() + interval '2 minutes'
      where user_id = v_user and id = v_order.id
      returning *;
    return;
  end loop;
end;
$$;

-- Desde por_revisar es un reintento consciente y reinicia effect_started; desde por_confirmar se conserva.
-- Las aprobaciones ya usadas siguen usadas.
create function public.confirm_order(p_id uuid) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
begin
  if v_user is null then
    raise exception 'Sin sesión' using errcode = '42501';
  end if;
  select * into v_order from public.orders where user_id = v_user and id = p_id for update;
  if not found then
    raise exception 'No existe esa orden' using errcode = 'P0002';
  end if;
  if v_order.status not in ('por_confirmar', 'por_revisar') then
    raise exception 'Esa orden no espera confirmación' using errcode = 'KA001';
  end if;

  update public.orders
  set status = 'en_cola', queued_at = now(), claimed_by = null,
      effect_started = v_order.effect_started and v_order.status <> 'por_revisar'
  where user_id = v_user and id = p_id;
end;
$$;

-- Devuelve si ya había efectos, leído con la orden bloqueada.
create function public.cancel_order(p_id uuid) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
begin
  if v_user is null then
    raise exception 'Sin sesión' using errcode = '42501';
  end if;
  select * into v_order from public.orders where user_id = v_user and id = p_id for update;
  if not found then
    raise exception 'No existe esa orden' using errcode = 'P0002';
  end if;
  if v_order.status in ('hecha', 'fallida', 'cancelada') then
    raise exception 'Esa orden ya terminó' using errcode = 'KA001';
  end if;

  update public.orders
  set status = 'cancelada', claim_token = null, lease_until = null, result = 'Cancelada por el usuario.'
  where user_id = v_user and id = p_id;
  update public.approvals
  set status = 'rechazada', resolved_at = now()
  where user_id = v_user and order_id = p_id and status in ('pendiente', 'aprobada');
  return v_order.effect_started;
end;
$$;

create function public.renew_order(p_id uuid, p_claim_token uuid) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
begin
  if v_user is null then
    raise exception 'Sin sesión' using errcode = '42501';
  end if;
  select * into v_order from public.orders where user_id = v_user and id = p_id for update;
  if not found then
    raise exception 'No existe esa orden' using errcode = 'P0002';
  end if;
  if (v_order.status = 'en_curso' and v_order.claim_token = p_claim_token and v_order.lease_until > now()) is not true then
    raise exception 'La reserva ya no es tuya' using errcode = 'KA002';
  end if;

  update public.orders set lease_until = now() + interval '2 minutes' where user_id = v_user and id = p_id;
end;
$$;

-- Idempotente por id. El contenido de una aprobación no cambia nunca.
create function public.request_approval(
  p_id uuid, p_order_id uuid, p_claim_token uuid, p_action text, p_preview jsonb, p_payload_hash text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
  v_old public.approvals;
begin
  if v_user is null then
    raise exception 'Sin sesión' using errcode = '42501';
  end if;
  if p_id is null or (length(p_action) <= 200 and p_action ~ '\S') is not true
    or (jsonb_typeof(p_preview) <> 'null' and octet_length(p_preview::text) <= 524288) is not true
    or (p_payload_hash ~ '^[0-9a-f]{64}$') is not true then
    raise exception 'Aprobación inválida (contenido máximo: 512 KB)' using errcode = '22023';
  end if;

  select * into v_order from public.orders where user_id = v_user and id = p_order_id for update;
  if not found then
    raise exception 'No existe esa orden' using errcode = 'P0002';
  end if;

  select * into v_old from public.approvals where user_id = v_user and id = p_id;
  if found then
    if (v_old.order_id, v_old.action, v_old.preview, v_old.payload_hash)
      is distinct from (p_order_id, p_action, p_preview, p_payload_hash) then
      raise exception 'Esa aprobación ya existe con otro contenido' using errcode = 'KA003';
    end if;
    if v_old.status in ('usada', 'rechazada') then
      raise exception 'Esa aprobación ya se usó o se rechazó' using errcode = 'KA003';
    end if;
    return;
  end if;

  if (v_order.status = 'en_curso' and v_order.claim_token = p_claim_token and v_order.lease_until > now()) is not true then
    raise exception 'La reserva ya no es tuya' using errcode = 'KA002';
  end if;

  insert into public.approvals (user_id, id, order_id, action, preview, payload_hash)
  values (v_user, p_id, p_order_id, p_action, p_preview, p_payload_hash);
  update public.orders
  set status = 'espera_aprobacion', claimed_by = null, claim_token = null, lease_until = null
  where user_id = v_user and id = p_order_id;
end;
$$;

create function public.resolve_approval(p_id uuid, p_approve boolean) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_order_id uuid;
  v_order public.orders;
  v_approval public.approvals;
begin
  if v_user is null then
    raise exception 'Sin sesión' using errcode = '42501';
  end if;
  if p_approve is null then
    raise exception 'Falta la decisión' using errcode = '22023';
  end if;
  -- order_id no cambia nunca: se puede leer antes de bloquear.
  select order_id into v_order_id from public.approvals where user_id = v_user and id = p_id;
  if not found then
    raise exception 'No existe esa aprobación' using errcode = 'P0002';
  end if;
  select * into v_order from public.orders where user_id = v_user and id = v_order_id for update;
  select * into v_approval from public.approvals where user_id = v_user and id = p_id for update;
  if v_approval.status <> 'pendiente' then
    raise exception 'Esa aprobación ya estaba resuelta' using errcode = 'KA003';
  end if;
  if v_order.status <> 'espera_aprobacion' then
    raise exception 'La orden ya no espera aprobación' using errcode = 'KA001';
  end if;

  update public.approvals
  set status = case when p_approve then 'aprobada' else 'rechazada' end, resolved_at = now()
  where user_id = v_user and id = p_id;

  if p_approve then
    update public.orders set status = 'en_cola', queued_at = now() where user_id = v_user and id = v_order_id;
  else
    update public.orders
    set status = 'cancelada', result = 'Cancelada: se rechazó la aprobación.'
    where user_id = v_user and id = v_order_id;
    update public.approvals
    set status = 'rechazada', resolved_at = now()
    where user_id = v_user and order_id = v_order_id and status = 'aprobada';
  end if;
end;
$$;

-- Una sola vez y con el mismo contenido. Marca effect_started antes de que ocurra el efecto
-- y renueva la reserva, para que no venza mientras ocurre.
create function public.use_approval(p_id uuid, p_claim_token uuid, p_hash text) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_order_id uuid;
  v_order public.orders;
  v_approval public.approvals;
begin
  if v_user is null then
    raise exception 'Sin sesión' using errcode = '42501';
  end if;
  select order_id into v_order_id from public.approvals where user_id = v_user and id = p_id;
  if not found then
    raise exception 'No existe esa aprobación' using errcode = 'P0002';
  end if;
  select * into v_order from public.orders where user_id = v_user and id = v_order_id for update;
  if (v_order.status = 'en_curso' and v_order.claim_token = p_claim_token and v_order.lease_until > now()) is not true then
    raise exception 'La reserva ya no es tuya' using errcode = 'KA002';
  end if;
  select * into v_approval from public.approvals where user_id = v_user and id = p_id for update;
  if (v_approval.status = 'aprobada' and v_approval.payload_hash = p_hash) is not true then
    raise exception 'La aprobación no vale: no está aprobada, ya se usó o el contenido cambió' using errcode = 'KA003';
  end if;

  update public.approvals set status = 'usada' where user_id = v_user and id = p_id;
  update public.orders set effect_started = true, lease_until = now() + interval '2 minutes'
  where user_id = v_user and id = v_order_id;
end;
$$;

create function public.finish_order(p_id uuid, p_claim_token uuid, p_status text, p_result text) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
begin
  if v_user is null then
    raise exception 'Sin sesión' using errcode = '42501';
  end if;
  if (p_status in ('hecha', 'fallida')) is not true or length(p_result) > 20000 then
    raise exception 'Cierre inválido (resultado máximo: 20000 caracteres)' using errcode = '22023';
  end if;
  select * into v_order from public.orders where user_id = v_user and id = p_id for update;
  if not found then
    raise exception 'No existe esa orden' using errcode = 'P0002';
  end if;
  if (v_order.status = 'en_curso' and v_order.claim_token = p_claim_token and v_order.lease_until > now()) is not true then
    raise exception 'La reserva ya no es tuya' using errcode = 'KA002';
  end if;

  update public.orders
  set status = p_status, result = p_result, claim_token = null, lease_until = null
  where user_id = v_user and id = p_id;
end;
$$;

revoke all on function public.requeue_expired(uuid) from public, anon, authenticated, service_role;
revoke all on function public.create_order(uuid, text, text, text, text[], timestamptz) from public, anon, authenticated;
revoke all on function public.claim_order(text, text[]) from public, anon, authenticated;
revoke all on function public.confirm_order(uuid) from public, anon, authenticated;
revoke all on function public.cancel_order(uuid) from public, anon, authenticated;
revoke all on function public.renew_order(uuid, uuid) from public, anon, authenticated;
revoke all on function public.request_approval(uuid, uuid, uuid, text, jsonb, text) from public, anon, authenticated;
revoke all on function public.resolve_approval(uuid, boolean) from public, anon, authenticated;
revoke all on function public.use_approval(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.finish_order(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.create_order(uuid, text, text, text, text[], timestamptz) to authenticated;
grant execute on function public.claim_order(text, text[]) to authenticated;
grant execute on function public.confirm_order(uuid) to authenticated;
grant execute on function public.cancel_order(uuid) to authenticated;
grant execute on function public.renew_order(uuid, uuid) to authenticated;
grant execute on function public.request_approval(uuid, uuid, uuid, text, jsonb, text) to authenticated;
grant execute on function public.resolve_approval(uuid, boolean) to authenticated;
grant execute on function public.use_approval(uuid, uuid, text) to authenticated;
grant execute on function public.finish_order(uuid, uuid, text, text) to authenticated;
