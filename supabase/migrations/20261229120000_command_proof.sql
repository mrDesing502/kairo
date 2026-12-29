-- La prueba de la clave de comandos: un HMAC que el equipo que ejecuta comprueba. La clave nunca llega aquí.
alter table public.approvals add column proof text check (proof ~ '^[0-9a-f]{64}$');

-- Se quita la anterior: con un parámetro opcional, dos versiones serían ambiguas.
drop function public.resolve_approval(uuid, boolean);

create function public.resolve_approval(p_id uuid, p_approve boolean, p_proof text default null) returns void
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
  if p_proof !~ '^[0-9a-f]{64}$' then
    raise exception 'La prueba no tiene la forma esperada' using errcode = '22023';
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
  set status = case when p_approve then 'aprobada' else 'rechazada' end, resolved_at = now(),
    proof = case when p_approve then p_proof end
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

revoke all on function public.resolve_approval(uuid, boolean, text) from public, anon, authenticated;
grant execute on function public.resolve_approval(uuid, boolean, text) to authenticated;
