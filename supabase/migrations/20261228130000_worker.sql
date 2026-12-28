-- Lo que necesita el ejecutor: órdenes ligadas a un equipo, devoluciones con espera y cierre repetible.
-- Se conserva el orden de bloqueo: primero la orden y después sus aprobaciones.

alter table public.orders
  add column device text check (device in ('pc', 'mac', 'telefono')), -- null: cualquiera
  add column not_before timestamptz,
  add column closed_token uuid; -- la ficha con la que se cerró; nunca se lee

grant select (device, not_before) on public.orders to authenticated;

-- Se quita la firma anterior: con el valor por defecto, dos firmas serían ambiguas.
drop function public.create_order(uuid, text, text, text, text[], timestamptz);

-- Repetir el mismo id no duplica ni modifica: gana la primera.
create function public.create_order(
  p_id uuid, p_type text, p_request text, p_project text, p_needs text[], p_created_at timestamptz,
  p_device text default null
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

  if p_device is not null and (p_device in ('pc', 'mac', 'telefono')) is not true then
    raise exception 'Equipo inválido' using errcode = '22023';
  end if;

  insert into public.orders (user_id, id, type, request, project, needs, device, created_at, queued_at)
  values (v_user, p_id, p_type, p_request, p_project, p_needs, p_device,
    least(p_created_at, now()), least(p_created_at, now()))
  on conflict (user_id, id) do nothing;
end;
$$;

-- Devuelve cero o una fila, con la ficha de reserva que piden las demás funciones.
create or replace function public.claim_order(p_device text, p_capabilities text[]) returns setof public.orders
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
      and (device is null or device = p_device)
      and (not_before is null or not_before <= now())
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
          lease_until = now() + interval '2 minutes', not_before = null, closed_token = null
      where user_id = v_user and id = v_order.id
      returning *;
    return;
  end loop;
end;
$$;

create or replace function public.confirm_order(p_id uuid) returns void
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
  set status = 'en_cola', queued_at = now(), claimed_by = null, not_before = null,
      effect_started = v_order.effect_started and v_order.status <> 'por_revisar'
  where user_id = v_user and id = p_id;
end;
$$;

-- Idempotente por id. Liga la orden al equipo que preparó el trabajo: aprobar desde otro no cambia quién ejecuta.
create or replace function public.request_approval(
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

  -- Dos permisos vigentes para lo mismo permitirían hacerlo dos veces: vale solo el último.
  update public.approvals
  set status = 'rechazada', resolved_at = now()
  where user_id = v_user and order_id = p_order_id and status = 'aprobada' and payload_hash = p_payload_hash;

  insert into public.approvals (user_id, id, order_id, action, preview, payload_hash)
  values (v_user, p_id, p_order_id, p_action, p_preview, p_payload_hash);
  update public.orders
  set status = 'espera_aprobacion', device = claimed_by, claimed_by = null, claim_token = null, lease_until = null
  where user_id = v_user and id = p_order_id;
end;
$$;

create or replace function public.finish_order(p_id uuid, p_claim_token uuid, p_status text, p_result text) returns void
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
  -- Se puede repetir si se perdió la respuesta: misma ficha, mismo estado y mismo resultado.
  if v_order.closed_token = p_claim_token and v_order.status = p_status
    and v_order.status in ('hecha', 'fallida') and v_order.result is not distinct from p_result then
    return;
  end if;
  if (v_order.status = 'en_curso' and v_order.claim_token = p_claim_token and v_order.lease_until > now()) is not true then
    raise exception 'La reserva ya no es tuya' using errcode = 'KA002';
  end if;

  update public.orders
  set status = p_status, result = p_result, closed_token = p_claim_token, claim_token = null, lease_until = null
  where user_id = v_user and id = p_id;
end;
$$;

-- Suelta la reserva sin cerrar. Con efectos no vuelve sola a la cola.
create function public.release_order(p_id uuid, p_claim_token uuid, p_delay_seconds int) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
  v_status text;
begin
  if v_user is null then
    raise exception 'Sin sesión' using errcode = '42501';
  end if;
  if (p_delay_seconds between 0 and 86400) is not true then
    raise exception 'La espera va de 0 a 86400 segundos' using errcode = '22023';
  end if;
  select * into v_order from public.orders where user_id = v_user and id = p_id for update;
  if not found then
    raise exception 'No existe esa orden' using errcode = 'P0002';
  end if;
  if (v_order.status = 'en_curso' and v_order.claim_token = p_claim_token and v_order.lease_until > now()) is not true then
    raise exception 'La reserva ya no es tuya' using errcode = 'KA002';
  end if;

  v_status := case when v_order.effect_started then 'por_revisar' else 'en_cola' end;
  update public.orders
  set status = v_status,
      claimed_by = case when v_order.effect_started then v_order.claimed_by end,
      claim_token = null,
      lease_until = null,
      not_before = case when not v_order.effect_started then now() + make_interval(secs => p_delay_seconds) end
  where user_id = v_user and id = p_id;
  return v_status;
end;
$$;

revoke all on function public.create_order(uuid, text, text, text, text[], timestamptz, text) from public, anon, authenticated;
revoke all on function public.claim_order(text, text[]) from public, anon, authenticated;
revoke all on function public.confirm_order(uuid) from public, anon, authenticated;
revoke all on function public.request_approval(uuid, uuid, uuid, text, jsonb, text) from public, anon, authenticated;
revoke all on function public.finish_order(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.release_order(uuid, uuid, int) from public, anon, authenticated;
grant execute on function public.create_order(uuid, text, text, text, text[], timestamptz, text) to authenticated;
grant execute on function public.claim_order(text, text[]) to authenticated;
grant execute on function public.confirm_order(uuid) to authenticated;
grant execute on function public.request_approval(uuid, uuid, uuid, text, jsonb, text) to authenticated;
grant execute on function public.finish_order(uuid, uuid, text, text) to authenticated;
grant execute on function public.release_order(uuid, uuid, int) to authenticated;
