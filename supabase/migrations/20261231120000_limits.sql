-- Topes contra un reloj mal puesto o una sesión robada: sellos, tamaños, filas por usuario y días.
-- Errores propios nuevos: KA004 la hora del equipo está adelantada, KA005 se llegó a un tope de filas.
-- `create or replace` conserva los permisos de cada función.

create or replace function public.push_records(p_records jsonb) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_seq bigint;
  v_new jsonb;
  v_old public.records;
  v_created timestamptz;
  v_fields jsonb;
  v_stamps jsonb;
  -- Los 15 dígitos del sello más adelantado que se admite: MAX_STAMP_AHEAD_MS en stamp.ts.
  v_limit text := lpad((floor(extract(epoch from now() + interval '24 hours') * 1000))::bigint::text, 15, '0');
  -- Filas del usuario; se cuentan una vez, al llegar la primera nueva.
  v_rows bigint;
begin
  if v_user is null then
    raise exception 'Sin sesión' using errcode = '42501';
  end if;

  if p_records is null or jsonb_typeof(p_records) <> 'array' then
    raise exception 'Se esperaba una lista de registros' using errcode = '22023';
  end if;
  if jsonb_array_length(p_records) > 200 then
    raise exception 'Máximo 200 registros por envío' using errcode = '22023';
  end if;
  if octet_length(p_records::text) > 2097152 then
    raise exception 'El envío supera los 2 MB' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_records) as e(r) where octet_length(r::text) > 262144) then
    raise exception 'Un registro supera los 256 KB' using errcode = '22023';
  end if;

  -- Mismas reglas que recordEnvelopeSchema. Los case evitan evaluar sobre un tipo equivocado.
  if exists (
    select 1
    from jsonb_array_elements(p_records) as e(r)
    where not coalesce(
      case when jsonb_typeof(r) = 'object' then
        jsonb_typeof(r -> 'kind') = 'string'
        and r ->> 'kind' in ('task', 'suggestion', 'event', 'digest', 'settings', 'focus_day', 'focus_pass', 'focus_log')
        and jsonb_typeof(r -> 'id') = 'string'
        -- Zod cuenta unidades UTF-16: los caracteres fuera del plano básico valen 2.
        and length(r ->> 'id') >= 1
        and length(r ->> 'id')
          + length(regexp_replace(r ->> 'id', U&'[^\+010000-\+10FFFF]', '', 'g')) <= 200
        and jsonb_typeof(r -> 'createdAt') = 'string'
        and r ->> 'createdAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$'
        and pg_input_is_valid(r ->> 'createdAt', 'timestamptz')
        and case when jsonb_typeof(r -> 'fields') = 'object' and jsonb_typeof(r -> 'stamps') = 'object' then
          array(select k from jsonb_object_keys(r -> 'fields') as k order by k)
            = array(select k from jsonb_object_keys(r -> 'stamps') as k order by k)
          and not exists (
            select 1
            from jsonb_each(r -> 'stamps') as s
            where jsonb_typeof(s.value) <> 'string'
              or (s.value #>> '{}') collate "C" !~ '^[0-9]{15}-[0-9]{6}-[A-Za-z0-9_-]{1,64}$'
          )
        end
      end, false)
  ) then
    raise exception 'Registro inválido' using errcode = '22023';
  end if;

  -- Después de validar la forma, y comparando texto: no se convierte nada. Con un código que no es 22023
  -- para que el cliente no aparte los registros: lo que falla es la hora del equipo.
  if exists (
    select 1
    from jsonb_array_elements(p_records) as e(r), jsonb_each_text(e.r -> 'stamps') as s
    where left(s.value, 15) collate "C" > v_limit
  ) then
    raise exception 'La hora de este equipo está adelantada' using errcode = 'KA004';
  end if;

  -- Un envío a la vez por usuario, antes de leer: así ningún seq mayor se confirma antes que uno menor.
  perform pg_advisory_xact_lock(hashtextextended('public.records:' || v_user::text, 0));

  select coalesce(max(seq), 0) into v_seq from public.records where user_id = v_user;

  -- De uno en uno, para que un registro repetido en el envío se fusione con el anterior.
  for v_new in select e.r from jsonb_array_elements(p_records) as e(r) loop
    select * into v_old from public.records
    where user_id = v_user and kind = v_new ->> 'kind' and id = v_new ->> 'id';

    if not found then
      -- El bloqueo por usuario de arriba impide que otro envío cuente a la vez.
      if v_rows is null then
        select count(*) into v_rows from public.records where user_id = v_user;
      end if;
      if v_rows >= 100000 then
        raise exception 'La nube llegó al tope de registros (100000)' using errcode = 'KA005';
      end if;
      v_rows := v_rows + 1;
      v_seq := v_seq + 1;
      insert into public.records (user_id, kind, id, created_at, fields, stamps, seq)
      values (v_user, v_new ->> 'kind', v_new ->> 'id', (v_new ->> 'createdAt')::timestamptz,
        v_new -> 'fields', v_new -> 'stamps', v_seq);
      continue;
    end if;

    -- Gana lo nuevo solo con un sello estrictamente mayor, si el campo no existía o si el guardado
    -- está adelantado (llegó antes de que existiera el tope).
    select
      coalesce(jsonb_object_agg(k.key, case when w.incoming then v_new -> 'fields' -> k.key else v_old.fields -> k.key end), '{}'),
      coalesce(jsonb_object_agg(k.key, case when w.incoming then v_new -> 'stamps' -> k.key else v_old.stamps -> k.key end), '{}')
    into v_fields, v_stamps
    from (
      select jsonb_object_keys(v_old.stamps) as key
      union
      select jsonb_object_keys(v_new -> 'stamps')
    ) as k
    cross join lateral (
      select (v_new -> 'stamps') ? k.key and (
        not v_old.stamps ? k.key
        or (v_new -> 'stamps' ->> k.key) collate "C" > (v_old.stamps ->> k.key) collate "C"
        or left(v_old.stamps ->> k.key, 15) collate "C" > v_limit
      ) as incoming
    ) as w;

    if octet_length(jsonb_build_object('kind', v_old.kind, 'id', v_old.id, 'createdAt', v_new -> 'createdAt',
      'fields', v_fields, 'stamps', v_stamps)::text) > 262144 then
      raise exception 'El registro fusionado supera los 256 KB' using errcode = '22023';
    end if;

    v_created := least(v_old.created_at, (v_new ->> 'createdAt')::timestamptz);

    if (v_fields, v_stamps, v_created) is distinct from (v_old.fields, v_old.stamps, v_old.created_at) then
      v_seq := v_seq + 1;
      update public.records
      set fields = v_fields, stamps = v_stamps, created_at = v_created, seq = v_seq
      where user_id = v_user and kind = v_old.kind and id = v_old.id;
    end if;
  end loop;
end;
$$;

create or replace function public.create_order(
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

  -- Uno a la vez por usuario, para que el tope no se salte. Repetir una ya creada no cuenta.
  perform pg_advisory_xact_lock(hashtextextended('public.orders:' || v_user::text, 0));
  if not exists (select 1 from public.orders where user_id = v_user and id = p_id)
    and (select count(*) from public.orders where user_id = v_user) >= 20000 then
    raise exception 'La nube llegó al tope de órdenes (20000)' using errcode = 'KA005';
  end if;

  insert into public.orders (user_id, id, type, request, project, needs, device, created_at, queued_at)
  values (v_user, p_id, p_type, p_request, p_project, p_needs, p_device,
    least(p_created_at, now()), least(p_created_at, now()))
  on conflict (user_id, id) do nothing;
end;
$$;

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

  -- Las repetidas ya volvieron arriba. El bloqueo va después del de la orden y nadie los toma al revés.
  perform pg_advisory_xact_lock(hashtextextended('public.approvals:' || v_user::text, 0));
  if (select count(*) from public.approvals where user_id = v_user) >= 20000 then
    raise exception 'La nube llegó al tope de aprobaciones (20000)' using errcode = 'KA005';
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

create or replace function public.claim_daily(p_day date, p_device text) returns boolean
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

  -- Hoy, ayer o mañana según el servidor: cubre cualquier zona horaria sin dejar llenar la tabla.
  if p_day not between (now() at time zone 'utc')::date - 1 and (now() at time zone 'utc')::date + 1 then
    raise exception 'Ese día no es hoy' using errcode = '22023';
  end if;

  insert into public.daily_claims (user_id, day, device)
  values (v_user, p_day, p_device)
  on conflict (user_id, day) do nothing;

  return (select device = p_device from public.daily_claims where user_id = v_user and day = p_day);
end;
$$;

-- La hora con la que cada equipo comprueba su reloj, en milisegundos.
create or replace function public.server_now() returns bigint
language sql
stable
set search_path = ''
as $$
  select floor(extract(epoch from now()) * 1000)::bigint;
$$;

revoke all on function public.server_now() from public, anon, authenticated;
grant execute on function public.server_now() to authenticated;
