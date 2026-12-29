create table oddly_cloud.draft_parts(
 job_id uuid references oddly_cloud.cloud_jobs(id), evidence_hash text not null,
 part text check(part in ('script','review','visuals','metadata')),
 payload jsonb not null check(jsonb_typeof(payload)='object' and octet_length(payload::text)<=32768),
 primary key(job_id,evidence_hash,part)
);
alter table oddly_cloud.draft_parts enable row level security;
revoke all on oddly_cloud.draft_parts from public,anon,authenticated,service_role,oddly_worker;
grant select,insert on oddly_cloud.draft_parts to oddly_executor;
create policy executor_parts on oddly_cloud.draft_parts for all to oddly_executor using(true) with check(true);

-- Null input reads a part. No row is JSON null; SQL null means denied.
create function oddly_cloud.draft_part(j uuid,o uuid,h text,k text,v jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare prior text; saved jsonb;
begin
 perform 1 from oddly_cloud.cloud_jobs where id=j and status='running' for update;
 if not found then return null; end if;
 perform 1 from oddly_cloud.cloud_execution_locks where job_id=j and owner_token=o and expires_at>clock_timestamp() for update;
 if not found then return null; end if;
 if k is null or k not in ('script','review','visuals','metadata')
 or not exists(select 1 from oddly_cloud.workflow_checkpoints join oddly_cloud.workflow_approvals using(job_id,stage,content_hash) where job_id=j and stage='evidence' and content_hash=h)
 or exists(select 1 from oddly_cloud.workflow_checkpoints where job_id=j and stage='draft') then return null; end if;
 prior:=case k when 'review' then 'script' when 'visuals' then 'review' when 'metadata' then 'visuals' end;
 if prior is not null and not exists(select 1 from oddly_cloud.draft_parts where job_id=j and evidence_hash=h and part=prior and (prior<>'review' or payload->'candidatePassed'='true'::jsonb)) then return null; end if;
 if v is not null then
   insert into oddly_cloud.draft_parts values(j,h,k,v) on conflict do nothing;
 end if;
 select payload into saved from oddly_cloud.draft_parts where job_id=j and evidence_hash=h and part=k;
 if v is not null and saved is distinct from v then return null; end if;
 return coalesce(saved,'null'::jsonb);
end $$;
grant create on schema oddly_cloud to oddly_executor;
alter function oddly_cloud.draft_part(uuid,uuid,text,text,jsonb) owner to oddly_executor;
revoke create on schema oddly_cloud from oddly_executor;
revoke all on function oddly_cloud.draft_part(uuid,uuid,text,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function oddly_cloud.draft_part(uuid,uuid,text,text,jsonb) to oddly_worker;
