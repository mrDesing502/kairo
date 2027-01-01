-- Admite `task_log`, el tiempo real trabajado en cada tarea. La función es la de limits.sql con ese
-- kind añadido; `create or replace` conserva sus permisos.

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
        and r ->> 'kind' in ('task', 'suggestion', 'event', 'digest', 'settings', 'focus_day', 'focus_pass', 'focus_log', 'task_log')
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
