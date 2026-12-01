create table if not exists public.records (
  collection text not null check (collection in ('config', 'lancamentos', 'contas', 'vacas', 'bezerros', 'lavouras')),
  id text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (collection, id)
);

create table if not exists public.deletion_audit (
  id bigint generated always as identity primary key,
  collection text not null check (collection in ('config', 'lancamentos', 'contas', 'vacas', 'bezerros', 'lavouras')),
  record_id text not null,
  record_data jsonb not null,
  reason text not null check (length(btrim(reason)) between 1 and 1000),
  deleted_by text not null check (deleted_by in ('gabriel', 'alipio')),
  deleted_at timestamptz not null default now()
);

create table if not exists public.activity_logs (
  id bigint generated always as identity primary key,
  username text not null check (username in ('gabriel', 'alipio')),
  event_type text not null check (event_type in ('login', 'logout', 'click', 'change')),
  target text not null check (length(target) between 1 and 250),
  field_name text check (field_name is null or length(field_name) between 1 and 120),
  created_at timestamptz not null default now()
);
create index if not exists activity_logs_created_at_idx
  on public.activity_logs (created_at desc, id desc);

create table if not exists public.location_history (
  id text primary key,
  username text not null check (username = 'alipio'),
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  accuracy double precision not null check (accuracy between 0 and 10000000),
  recorded_at timestamptz not null default now()
);
create index if not exists location_history_recorded_at_idx
  on public.location_history (recorded_at desc, id desc);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('animal-photos', 'animal-photos', false, 700000, array['image/jpeg']::text[])
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists animal_photos_restrict_client_access on storage.objects;
create policy animal_photos_restrict_client_access
on storage.objects as restrictive
for all to anon, authenticated
using (bucket_id <> 'animal-photos')
with check (bucket_id <> 'animal-photos');

alter table public.records drop constraint if exists records_collection_check;
alter table public.records
  add constraint records_collection_check
  check (collection in ('config', 'lancamentos', 'contas', 'vacas', 'bezerros', 'lavouras'));

alter table public.deletion_audit drop constraint if exists deletion_audit_collection_check;
alter table public.deletion_audit
  add constraint deletion_audit_collection_check
  check (collection in ('config', 'lancamentos', 'contas', 'vacas', 'bezerros', 'lavouras'));

alter table public.records enable row level security;
revoke all on table public.records from public, anon, authenticated;
grant all on table public.records to service_role;
alter table public.deletion_audit enable row level security;
revoke all on table public.deletion_audit from public, anon, authenticated;
grant all on table public.deletion_audit to service_role;
alter table public.activity_logs enable row level security;
revoke all on table public.activity_logs from public, anon, authenticated;
grant all on table public.activity_logs to service_role;
alter table public.location_history enable row level security;
revoke all on table public.location_history from public, anon, authenticated;
grant all on table public.location_history to service_role;

create or replace function public.write_activity_logs(p_username text, p_events jsonb)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  event_item jsonb;
  event_type text;
  event_target text;
  event_field text;
  inserted_count integer := 0;
begin
  if p_username is null or p_username not in ('gabriel', 'alipio')
    or jsonb_typeof(p_events) is distinct from 'array'
    or jsonb_array_length(p_events) < 1 or jsonb_array_length(p_events) > 100 then
    raise exception 'Invalid activity log batch';
  end if;

  for event_item in select value from jsonb_array_elements(p_events) as entry(value) loop
    event_type := event_item ->> 'type';
    event_target := event_item ->> 'target';
    event_field := event_item ->> 'field';
    if event_type is null or event_type not in ('login', 'logout', 'click', 'change')
      or event_target is null or length(event_target) not between 1 and 250
      or (event_field is not null and length(event_field) not between 1 and 120) then
      raise exception 'Invalid activity log event';
    end if;

    insert into public.activity_logs (username, event_type, target, field_name)
    values (p_username, event_type, event_target, event_field);
    inserted_count := inserted_count + 1;
  end loop;

  return inserted_count;
end;
$$;
revoke all on function public.write_activity_logs(text, jsonb) from public, anon, authenticated;
grant execute on function public.write_activity_logs(text, jsonb) to service_role;

create or replace function public.delete_record(
  p_collection text,
  p_record_id text,
  p_reason text,
  p_deleted_by text
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  deleted_data jsonb;
begin
  if p_collection is null or p_collection not in ('config', 'lancamentos', 'contas', 'vacas', 'bezerros', 'lavouras')
    or p_record_id is null or p_record_id !~ '^[A-Za-z0-9_-]{1,128}$'
    or p_reason is null or length(btrim(p_reason)) not between 1 and 1000
    or p_deleted_by is null or p_deleted_by not in ('gabriel', 'alipio') then
    raise exception 'Invalid deletion data';
  end if;

  if p_collection = 'lancamentos' then
    perform pg_advisory_xact_lock(hashtext('controlefinan.cofre')::bigint);
  end if;

  select data into deleted_data
  from public.records
  where collection = p_collection and id = p_record_id
  for update;

  if not found then
    raise exception 'Record not found';
  end if;

  insert into public.deletion_audit (collection, record_id, record_data, reason, deleted_by)
  values (p_collection, p_record_id, deleted_data, btrim(p_reason), p_deleted_by);

  delete from public.records where collection = p_collection and id = p_record_id;
end;
$$;
revoke all on function public.delete_record(text, text, text, text) from public, anon, authenticated;
grant execute on function public.delete_record(text, text, text, text) to service_role;

create or replace function public.restore_records(p_records jsonb)
returns void
language plpgsql
set search_path = ''
as $$
declare
  item jsonb;
  item_collection text;
  item_id text;
begin
  if jsonb_typeof(p_records) is distinct from 'array' then
    raise exception 'Invalid restore batch';
  end if;
  if jsonb_array_length(p_records) = 0 or jsonb_array_length(p_records) > 5000 then
    raise exception 'Invalid restore batch';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_records) as entry(value)
    group by entry.value ->> 'collection', entry.value ->> 'id'
    having count(*) > 1
  ) then
    raise exception 'Duplicate record identifier';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_records) as entry(value)
    where (entry.value ->> 'collection' = 'config' and entry.value ->> 'id' = 'cofre')
      or (entry.value ->> 'collection' = 'lancamentos'
        and entry.value -> 'data' ->> 'cofre' in ('deposit', 'withdrawal', 'manual'))
  ) then
    perform pg_advisory_xact_lock(hashtext('controlefinan.cofre')::bigint);
  end if;

  for item in select value from jsonb_array_elements(p_records) as entry(value) loop
    if jsonb_typeof(item -> 'collection') is distinct from 'string'
      or jsonb_typeof(item -> 'id') is distinct from 'string'
      or jsonb_typeof(item -> 'data') is distinct from 'object' then
      raise exception 'Invalid restore record';
    end if;
    item_collection := item ->> 'collection';
    item_id := item ->> 'id';
    if item_collection is null or item_id is null
      or item_collection not in ('config', 'lancamentos', 'contas', 'vacas', 'bezerros', 'lavouras')
      or item_id !~ '^[A-Za-z0-9_-]{1,128}$' then
      raise exception 'Invalid restore identifier';
    end if;

    insert into public.records (collection, id, data)
    values (
      item_collection,
      item_id,
      case when item_collection = 'bezerros'
        then (item -> 'data') - array['photoAnimal', 'photoTag', 'photoAnimalVersion', 'photoTagVersion']
        else item -> 'data'
      end
    )
    on conflict (collection, id) do update
    set data = case when excluded.collection = 'bezerros'
      then public.records.data || excluded.data
      else excluded.data
    end;
  end loop;
end;
$$;
revoke all on function public.restore_records(jsonb) from public, anon, authenticated;
grant execute on function public.restore_records(jsonb) to service_role;

drop function if exists public.pay_bill(text, text, text, date);
create or replace function public.pay_bill(
  p_bill_id text,
  p_movement_id text,
  p_who text,
  p_date date,
  p_deleted_by text
)
returns text
language plpgsql
set search_path = ''
as $$
declare
  bill_data jsonb;
  bill_value numeric;
begin
  select data into bill_data
  from public.records
  where collection = 'contas' and id = p_bill_id
  for update;

  if not found then
    raise exception 'Bill not found';
  end if;
  if jsonb_typeof(bill_data -> 'value') is distinct from 'number' then
    raise exception 'Invalid bill value';
  end if;
  bill_value := (bill_data ->> 'value')::numeric;
  if bill_value <= 0 or bill_value > 1000000000000 or p_movement_id is null or p_date is null
    or p_deleted_by is null or p_deleted_by not in ('gabriel', 'alipio') then
    raise exception 'Invalid payment data';
  end if;

  insert into public.records (collection, id, data)
  values (
    'lancamentos',
    p_movement_id,
    jsonb_build_object(
      'type', 'out',
      'value', bill_value,
      'desc', coalesce(bill_data ->> 'desc', ''),
      'cat', 'Contas a pagar',
      'date', p_date::text,
      'who', coalesce(p_who, ''),
      'ts', (extract(epoch from clock_timestamp()) * 1000)::bigint
    )
  );

  insert into public.deletion_audit (collection, record_id, record_data, reason, deleted_by)
  values ('contas', p_bill_id, bill_data, 'Conta paga.', p_deleted_by);

  delete from public.records where collection = 'contas' and id = p_bill_id;
  return p_movement_id;
end;
$$;
revoke all on function public.pay_bill(text, text, text, date, text) from public, anon, authenticated;
grant execute on function public.pay_bill(text, text, text, date, text) to service_role;

drop function if exists public.set_cofre_balance(numeric);

do $$
declare
  opening_balance numeric;
  transaction_balance numeric;
  current_balance numeric;
begin
  perform pg_advisory_xact_lock(hashtext('controlefinan.cofre')::bigint);

  select coalesce((data ->> 'value')::numeric, 0)
  into opening_balance
  from public.records
  where collection = 'config' and id = 'cofre';

  if coalesce(opening_balance, 0) <> 0
    and not exists (
      select 1 from public.records
      where collection = 'lancamentos' and id = 'cofre-manual-initial'
    ) then
    select coalesce(sum(
      case
        when data ->> 'cofre' = 'deposit'
          and data ->> 'type' = 'out'
          and jsonb_typeof(data -> 'value') = 'number'
          then (data ->> 'value')::numeric
        when data ->> 'cofre' = 'withdrawal'
          and data ->> 'type' = 'in'
          and jsonb_typeof(data -> 'value') = 'number'
          then -(data ->> 'value')::numeric
        else 0
      end
    ), 0)
    into transaction_balance
    from public.records
    where collection = 'lancamentos'
      and data ->> 'cofre' in ('deposit', 'withdrawal');

    current_balance := opening_balance + transaction_balance;
    insert into public.records (collection, id, data)
    values (
      'lancamentos',
      'cofre-manual-initial',
      jsonb_build_object(
        'type', 'in',
        'value', greatest(opening_balance, 0),
        'desc', 'Saldo manual inicial migrado para o COFRE',
        'cat', 'COFRE',
        'date', current_date::text,
        'who', '',
        'cofre', 'manual',
        'cofreDelta', opening_balance,
        'ts', (extract(epoch from clock_timestamp()) * 1000)::bigint
      )
    );

    update public.records
    set data = jsonb_build_object('value', 0)
    where collection = 'config' and id = 'cofre';
  end if;
end;
$$;

create or replace function public.deposit_cofre(p_record_id text, p_data jsonb)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_record_id is null or p_record_id !~ '^[A-Za-z0-9_-]{1,128}$'
    or jsonb_typeof(p_data) is distinct from 'object'
    or p_data ->> 'type' is distinct from 'out'
    or p_data ->> 'cofre' is distinct from 'deposit'
    or jsonb_typeof(p_data -> 'value') is distinct from 'number' then
    raise exception 'Invalid cofre deposit';
  end if;
  if (p_data ->> 'value')::numeric <= 0 or (p_data ->> 'value')::numeric > 1000000000000 then
    raise exception 'Invalid cofre deposit';
  end if;

  perform pg_advisory_xact_lock(hashtext('controlefinan.cofre')::bigint);
  insert into public.records (collection, id, data)
  values ('lancamentos', p_record_id, p_data);
end;
$$;
revoke all on function public.deposit_cofre(text, jsonb) from public, anon, authenticated;
grant execute on function public.deposit_cofre(text, jsonb) to service_role;

create or replace function public.withdraw_cofre(p_record_id text, p_data jsonb)
returns void
language plpgsql
set search_path = ''
as $$
declare
  cofre_balance numeric;
  withdrawal_value numeric;
begin
  if p_record_id is null or p_record_id !~ '^[A-Za-z0-9_-]{1,128}$'
    or jsonb_typeof(p_data) is distinct from 'object'
    or p_data ->> 'type' is distinct from 'in'
    or p_data ->> 'cofre' is distinct from 'withdrawal'
    or jsonb_typeof(p_data -> 'value') is distinct from 'number' then
    raise exception 'Invalid cofre withdrawal';
  end if;

  withdrawal_value := (p_data ->> 'value')::numeric;
  if withdrawal_value <= 0 or withdrawal_value > 1000000000000 then
    raise exception 'Invalid cofre withdrawal';
  end if;

  perform pg_advisory_xact_lock(hashtext('controlefinan.cofre')::bigint);

  select coalesce((
    select (data ->> 'value')::numeric
    from public.records
    where collection = 'config' and id = 'cofre'
  ), 0) + coalesce(sum(
    case
      when data ->> 'cofre' = 'deposit'
        and data ->> 'type' = 'out'
        and jsonb_typeof(data -> 'value') = 'number'
        then (data ->> 'value')::numeric
      when data ->> 'cofre' = 'withdrawal'
        and data ->> 'type' = 'in'
        and jsonb_typeof(data -> 'value') = 'number'
        then -(data ->> 'value')::numeric
      when data ->> 'cofre' = 'manual'
        and jsonb_typeof(data -> 'cofreDelta') = 'number'
        then (data ->> 'cofreDelta')::numeric
      else 0
    end
  ), 0)
  into cofre_balance
  from public.records
  where collection = 'lancamentos'
    and data ->> 'cofre' in ('deposit', 'withdrawal', 'manual');

  if withdrawal_value > cofre_balance then
    raise exception 'Insufficient cofre balance' using errcode = 'P0001';
  end if;

  insert into public.records (collection, id, data)
  values ('lancamentos', p_record_id, p_data);
end;
$$;
revoke all on function public.withdraw_cofre(text, jsonb) from public, anon, authenticated;
grant execute on function public.withdraw_cofre(text, jsonb) to service_role;

create or replace function public.set_cofre_balance(
  p_record_id text,
  p_balance numeric,
  p_username text,
  p_date date
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  transaction_balance numeric;
  current_balance numeric;
  adjustment numeric;
begin
  if p_record_id is null or p_record_id !~ '^[A-Za-z0-9_-]{1,128}$'
    or p_balance is null or p_balance < 0 or p_balance > 1000000000000
    or p_username is null or p_username not in ('gabriel', 'alipio')
    or p_date is null then
    raise exception 'Invalid cofre balance';
  end if;

  perform pg_advisory_xact_lock(hashtext('controlefinan.cofre')::bigint);

  select coalesce(sum(
    case
      when data ->> 'cofre' = 'deposit'
        and data ->> 'type' = 'out'
        and jsonb_typeof(data -> 'value') = 'number'
        then (data ->> 'value')::numeric
      when data ->> 'cofre' = 'withdrawal'
        and data ->> 'type' = 'in'
        and jsonb_typeof(data -> 'value') = 'number'
        then -(data ->> 'value')::numeric
      when data ->> 'cofre' = 'manual'
        and jsonb_typeof(data -> 'cofreDelta') = 'number'
        then (data ->> 'cofreDelta')::numeric
      else 0
    end
  ), 0)
  into transaction_balance
  from public.records
  where collection = 'lancamentos'
    and data ->> 'cofre' in ('deposit', 'withdrawal', 'manual');

  select coalesce((data ->> 'value')::numeric, 0)
  into current_balance
  from public.records
  where collection = 'config' and id = 'cofre';
  current_balance := coalesce(current_balance, 0) + transaction_balance;
  adjustment := p_balance - current_balance;
  if abs(adjustment) > 1000000000000 then
    raise exception 'Invalid cofre adjustment';
  end if;

  insert into public.records (collection, id, data)
  values (
    'lancamentos',
    p_record_id,
    jsonb_build_object(
      'type', 'in',
      'value', p_balance,
      'desc', 'Saldo manual do COFRE',
      'cat', 'COFRE',
      'date', p_date::text,
      'who', case p_username when 'alipio' then 'Alipio' else 'Gabriel' end,
      'cofre', 'manual',
      'cofreDelta', adjustment,
      'ts', (extract(epoch from clock_timestamp()) * 1000)::bigint
    )
  );
end;
$$;
revoke all on function public.set_cofre_balance(text, numeric, text, date) from public, anon, authenticated;
grant execute on function public.set_cofre_balance(text, numeric, text, date) to service_role;

create or replace function public.edit_cofre_balance(p_record_id text, p_data jsonb)
returns void
language plpgsql
set search_path = ''
as $$
declare
  existing_data jsonb;
  transaction_balance numeric;
  current_balance numeric;
  adjustment numeric;
begin
  if p_record_id is null or p_record_id !~ '^[A-Za-z0-9_-]{1,128}$'
    or jsonb_typeof(p_data) is distinct from 'object'
    or p_data ->> 'type' is distinct from 'in'
    or p_data ->> 'cofre' is distinct from 'manual'
    or jsonb_typeof(p_data -> 'value') is distinct from 'number' then
    raise exception 'Invalid manual cofre movement';
  end if;

  if (p_data ->> 'value')::numeric < 0 or (p_data ->> 'value')::numeric > 1000000000000 then
    raise exception 'Invalid manual cofre movement';
  end if;

  perform pg_advisory_xact_lock(hashtext('controlefinan.cofre')::bigint);

  select data into existing_data
  from public.records
  where collection = 'lancamentos' and id = p_record_id
  for update;
  if not found or existing_data ->> 'cofre' is distinct from 'manual' then
    raise exception 'Manual cofre movement not found';
  end if;

  select coalesce(sum(
    case
      when data ->> 'cofre' = 'deposit'
        and data ->> 'type' = 'out'
        and jsonb_typeof(data -> 'value') = 'number'
        then (data ->> 'value')::numeric
      when data ->> 'cofre' = 'withdrawal'
        and data ->> 'type' = 'in'
        and jsonb_typeof(data -> 'value') = 'number'
        then -(data ->> 'value')::numeric
      when data ->> 'cofre' = 'manual'
        and jsonb_typeof(data -> 'cofreDelta') = 'number'
        then (data ->> 'cofreDelta')::numeric
      else 0
    end
  ), 0)
  into transaction_balance
  from public.records
  where collection = 'lancamentos'
    and id <> p_record_id
    and data ->> 'cofre' in ('deposit', 'withdrawal', 'manual');

  select coalesce((data ->> 'value')::numeric, 0)
  into current_balance
  from public.records
  where collection = 'config' and id = 'cofre';
  adjustment := (p_data ->> 'value')::numeric - coalesce(current_balance, 0) - transaction_balance;
  if abs(adjustment) > 1000000000000 then
    raise exception 'Invalid cofre adjustment';
  end if;

  update public.records
  set data = p_data || jsonb_build_object('cofreDelta', adjustment)
  where collection = 'lancamentos' and id = p_record_id;
end;
$$;
revoke all on function public.edit_cofre_balance(text, jsonb) from public, anon, authenticated;
grant execute on function public.edit_cofre_balance(text, jsonb) to service_role;

create or replace function public.set_records_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;
drop trigger if exists records_updated_at on public.records;
create trigger records_updated_at
before update on public.records
for each row execute function public.set_records_updated_at();
