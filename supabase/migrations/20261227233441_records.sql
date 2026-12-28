-- Buzón de sincronización. La fusión imita a packages/core/src/record/merge.ts, salvo que
-- con el mismo sello el servidor conserva su valor.

create table public.records (
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null,
  id text not null,
  created_at timestamptz not null,
  fields jsonb not null,
  stamps jsonb not null,
  seq bigint not null,
  primary key (user_id, kind, id),
  unique (user_id, seq)
);

alter table public.records enable row level security;

create policy records_select_own on public.records
  for select to authenticated
  using ((select auth.uid()) = user_id);

revoke all on table public.records from public, anon, authenticated;
grant select on table public.records to authenticated;

-- security definer: es la única vía de escritura.
create function public.push_records(p_records jsonb) returns void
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

  -- Un envío a la vez por usuario, antes de leer: así ningún seq mayor se confirma antes que uno menor.
  perform pg_advisory_xact_lock(hashtextextended('public.records:' || v_user::text, 0));

  select coalesce(max(seq), 0) into v_seq from public.records where user_id = v_user;

  -- De uno en uno, para que un registro repetido en el envío se fusione con el anterior.
  for v_new in select e.r from jsonb_array_elements(p_records) as e(r) loop
    select * into v_old from public.records
    where user_id = v_user and kind = v_new ->> 'kind' and id = v_new ->> 'id';

    if not found then
      v_seq := v_seq + 1;
      insert into public.records (user_id, kind, id, created_at, fields, stamps, seq)
      values (v_user, v_new ->> 'kind', v_new ->> 'id', (v_new ->> 'createdAt')::timestamptz,
        v_new -> 'fields', v_new -> 'stamps', v_seq);
      continue;
    end if;

    -- Gana lo nuevo solo con un sello estrictamente mayor (o si el campo no existía).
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
      ) as incoming
    ) as w;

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

-- security invoker: el filtro lo garantiza RLS; la condición por usuario solo ayuda al índice.
create function public.pull_records(p_after bigint, p_limit int default 200)
returns table (kind text, id text, created_at timestamptz, fields jsonb, stamps jsonb, seq bigint)
language sql
stable
security invoker
set search_path = ''
as $$
  select r.kind, r.id, r.created_at, r.fields, r.stamps, r.seq
  from public.records as r
  where r.user_id = (select auth.uid()) and r.seq > coalesce(p_after, 0)
  order by r.seq
  limit least(greatest(coalesce(p_limit, 200), 1), 200);
$$;

revoke all on function public.push_records(jsonb) from public, anon, authenticated;
revoke all on function public.pull_records(bigint, int) from public, anon, authenticated;
grant execute on function public.push_records(jsonb) to authenticated;
grant execute on function public.pull_records(bigint, int) to authenticated;
