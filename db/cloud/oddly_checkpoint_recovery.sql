create function oddly_cloud.read_checkpoints(p_job uuid,p_owner uuid) returns jsonb language plpgsql security definer set search_path='' as $$
begin
 perform 1 from oddly_cloud.cloud_jobs where id=p_job and status='running' for update;
 if not found then return null; end if;
 perform 1 from oddly_cloud.cloud_execution_locks where job_id=p_job and owner_token=p_owner and expires_at>clock_timestamp() for update;
 if not found then return null; end if;
 return (select coalesce(jsonb_agg(jsonb_build_object('stage',c.stage,'payload',c.payload,'hash',c.content_hash,'approved',a.content_hash is not null) order by c.created_at),'[]'::jsonb) from oddly_cloud.workflow_checkpoints c left join oddly_cloud.workflow_approvals a on a.job_id=c.job_id and a.stage=c.stage and a.content_hash=c.content_hash where c.job_id=p_job);
end $$;
grant create on schema oddly_cloud to oddly_executor;
alter function oddly_cloud.read_checkpoints(uuid,uuid) owner to oddly_executor;
revoke create on schema oddly_cloud from oddly_executor;
revoke all on function oddly_cloud.read_checkpoints(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function oddly_cloud.read_checkpoints(uuid,uuid) to oddly_worker;
create function oddly_cloud.admin_approve_resume(p_job uuid,p_stage text,p_hash text) returns boolean language plpgsql security invoker set search_path='' as $$
begin
 if p_stage is null or p_stage not in ('evidence','draft','media') or p_hash is null then return false; end if;
 perform 1 from oddly_cloud.cloud_jobs where id=p_job and status='paused' for update;
 if not found then return false; end if;
 if not exists(select 1 from oddly_cloud.workflow_checkpoints where job_id=p_job and stage=p_stage and content_hash=p_hash) then return false; end if;
 insert into oddly_cloud.workflow_approvals(job_id,stage,content_hash) values(p_job,p_stage,p_hash) on conflict do nothing;
 if not exists(select 1 from oddly_cloud.workflow_approvals where job_id=p_job and stage=p_stage and content_hash=p_hash) then return false; end if;
 update oddly_cloud.cloud_jobs set status='queued' where id=p_job;
 return true;
end $$;
revoke all on function oddly_cloud.admin_approve_resume(uuid,text,text) from public,anon,authenticated,service_role,oddly_worker,oddly_executor;