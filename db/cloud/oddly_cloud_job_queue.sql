create function oddly_cloud.enqueue_job(p_key text) returns uuid language plpgsql security invoker set search_path='' as $$
declare j uuid;
begin
if p_key is null or length(trim(p_key)) not between 1 and 200 then raise exception 'invalid_job_key'; end if;
insert into oddly_cloud.cloud_jobs(dedupe_key) values(p_key) on conflict(dedupe_key) do update set dedupe_key=excluded.dedupe_key returning id into j;
return j;
end $$;
create function oddly_cloud.claim_job(p_owner uuid) returns uuid language plpgsql security invoker set search_path='' as $$
declare j uuid;
begin
if p_owner is null then return null; end if;
select a.id into j from oddly_cloud.cloud_jobs a where a.status='queued' or (a.status='running' and not exists(select 1 from oddly_cloud.cloud_execution_locks l where l.job_id=a.id and l.expires_at>clock_timestamp())) order by a.created_at,a.id limit 1 for update of a skip locked;
if not found then return null; end if;
insert into oddly_cloud.cloud_execution_locks values(j,p_owner,clock_timestamp()+interval '10 minutes') on conflict(job_id) do update set owner_token=excluded.owner_token,expires_at=excluded.expires_at;
update oddly_cloud.cloud_jobs set status='running' where id=j;
insert into oddly_cloud.cloud_job_events(job_id,event_type) values(j,'claimed');
return j;
end $$;
create function oddly_cloud.finish_job(p_job uuid,p_owner uuid,p_status text) returns boolean language plpgsql security invoker set search_path='' as $$
begin
if p_status is null or p_status not in ('completed','paused','failed') then return false; end if;
perform 1 from oddly_cloud.cloud_jobs where id=p_job and status='running' for update;
if not found then return false; end if;
perform 1 from oddly_cloud.cloud_execution_locks where job_id=p_job and owner_token=p_owner and expires_at>clock_timestamp() for update;
if not found then return false; end if;
update oddly_cloud.cloud_jobs set status=p_status where id=p_job;
delete from oddly_cloud.cloud_execution_locks where job_id=p_job;
insert into oddly_cloud.cloud_job_events(job_id,event_type) values(p_job,p_status);
return true;
end $$;
revoke all on function oddly_cloud.enqueue_job(text),oddly_cloud.claim_job(uuid),oddly_cloud.finish_job(uuid,uuid,text) from public,anon,authenticated,service_role;