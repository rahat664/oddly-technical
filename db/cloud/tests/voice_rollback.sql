begin;
do $$
declare j uuid; o uuid:=gen_random_uuid(); e text; h text; t text; digest text;
begin
 for i in 1..5 loop
 j:=gen_random_uuid();
 insert into oddly_cloud.cloud_jobs(id,dedupe_key,status) values(j,j::text,'running');
 insert into oddly_cloud.cloud_execution_locks values(j,o,clock_timestamp()+interval '5 minutes');
 e:=oddly_cloud.save_checkpoint(j,o,'evidence','{}');
 insert into oddly_cloud.workflow_approvals(job_id,stage,content_hash) values(j,'evidence',e);
 t:=repeat('x',case when i=1 then 1001 else 1000 end);
 digest:=encode(sha256(convert_to(t,'UTF8')),'hex');
 h:=oddly_cloud.save_checkpoint(j,o,'draft',jsonb_build_object('evidenceHash',e,'quality',jsonb_build_object('candidatePassed',true),'script',jsonb_build_object('draft',jsonb_build_object('segments',jsonb_build_array(jsonb_build_object('narration',t))))));
 if oddly_cloud.reserve_voice(j,o,h,digest) then raise exception 'unapproved'; end if;
 insert into oddly_cloud.workflow_approvals(job_id,stage,content_hash) values(j,'draft',h);
 if i=1 then update oddly_cloud.tts_policy set enabled=true; end if;
 if i=2 then
 update oddly_cloud.tts_policy set enabled=false;
 if oddly_cloud.reserve_voice(j,o,h,digest) then raise exception 'disabled'; end if;
 update oddly_cloud.tts_policy set enabled=true;
 update oddly_cloud.cloud_execution_locks set expires_at=clock_timestamp() where job_id=j;
 if oddly_cloud.reserve_voice(j,o,h,digest) then raise exception 'expired'; end if;
 update oddly_cloud.cloud_execution_locks set expires_at=clock_timestamp()+interval '5 minutes' where job_id=j;
 end if;
 if oddly_cloud.reserve_voice(j,gen_random_uuid(),h,digest) or oddly_cloud.reserve_voice(j,o,h,'wrong') or oddly_cloud.reserve_voice(j,o,'wrong',digest) then raise exception 'binding'; end if;
 if oddly_cloud.reserve_voice(j,o,h,digest) is distinct from (i between 2 and 4) then raise exception 'limit %',i; end if;
 if oddly_cloud.reserve_voice(j,o,h,digest) then raise exception 'duplicate'; end if;
 end loop;
end $$;
select sum(characters),count(*) from oddly_cloud.tts_usage;
rollback;