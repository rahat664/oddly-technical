create table oddly_cloud.workflow_checkpoints (
 job_id uuid not null references oddly_cloud.cloud_jobs(id),
 stage text not null check(stage in ('evidence','draft','media')),
 payload jsonb not null check(octet_length(payload::text)<=262144),
 content_hash text not null check(content_hash=encode(sha256(convert_to(payload::text,'UTF8')),'hex')),
 created_at timestamptz not null default clock_timestamp(), primary key(job_id,stage)
);
create table oddly_cloud.workflow_approvals (
 job_id uuid not null, stage text not null, content_hash text not null check(content_hash ~ '^[0-9a-f]{64}$'),
 approved_by name not null default current_user, approved_at timestamptz not null default clock_timestamp(),
 primary key(job_id,stage), foreign key(job_id,stage) references oddly_cloud.workflow_checkpoints(job_id,stage)
);
alter table oddly_cloud.workflow_checkpoints enable row level security;
alter table oddly_cloud.workflow_approvals enable row level security;
revoke all on oddly_cloud.workflow_checkpoints,oddly_cloud.workflow_approvals from public,anon,authenticated,service_role,oddly_worker;
grant select,insert on oddly_cloud.workflow_checkpoints to oddly_executor;
grant select on oddly_cloud.workflow_approvals to oddly_executor;
create policy checkpoint_read on oddly_cloud.workflow_checkpoints for select to oddly_executor using(true);
create policy checkpoint_insert on oddly_cloud.workflow_checkpoints for insert to oddly_executor with check(true);
create policy approval_read on oddly_cloud.workflow_approvals for select to oddly_executor using(true);
create function oddly_cloud.save_checkpoint(p_job uuid,p_owner uuid,p_stage text,p_payload jsonb) returns text language plpgsql security definer set search_path='' as $$
declare h text; prior text;
begin
 if p_stage is null or p_stage not in ('evidence','draft','media') or p_payload is null then return null; end if;
 perform 1 from oddly_cloud.cloud_jobs where id=p_job and status='running' for update;
 if not found then return null; end if;
 perform 1 from oddly_cloud.cloud_execution_locks where job_id=p_job and owner_token=p_owner and expires_at>clock_timestamp() for update;
 if not found then return null; end if;
 prior:=case p_stage when 'draft' then 'evidence' when 'media' then 'draft' else null end;
 if prior is not null and not exists(select 1 from oddly_cloud.workflow_checkpoints c join oddly_cloud.workflow_approvals a using(job_id,stage) where c.job_id=p_job and c.stage=prior and c.content_hash=a.content_hash) then return null; end if;
 insert into oddly_cloud.workflow_checkpoints(job_id,stage,payload,content_hash) values(p_job,p_stage,p_payload,encode(sha256(convert_to(p_payload::text,'UTF8')),'hex')) on conflict do nothing;
 select content_hash into h from oddly_cloud.workflow_checkpoints where job_id=p_job and stage=p_stage and payload=p_payload;
 return h;
end $$;
create function oddly_cloud.renew_lease(p_job uuid,p_owner uuid) returns boolean language plpgsql security definer set search_path='' as $$
begin
 perform 1 from oddly_cloud.cloud_jobs where id=p_job and status='running' for update;
 if not found then return false; end if;
 update oddly_cloud.cloud_execution_locks set expires_at=clock_timestamp()+interval '10 minutes' where job_id=p_job and owner_token=p_owner and expires_at>clock_timestamp();
 return found;
end $$;
grant create on schema oddly_cloud to oddly_executor;
alter function oddly_cloud.save_checkpoint(uuid,uuid,text,jsonb) owner to oddly_executor;
alter function oddly_cloud.renew_lease(uuid,uuid) owner to oddly_executor;
revoke create on schema oddly_cloud from oddly_executor;
revoke all on function oddly_cloud.save_checkpoint(uuid,uuid,text,jsonb),oddly_cloud.renew_lease(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function oddly_cloud.save_checkpoint(uuid,uuid,text,jsonb),oddly_cloud.renew_lease(uuid,uuid) to oddly_worker;