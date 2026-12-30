begin;
do $$
declare k text:='test owner'; a uuid; c jsonb; p jsonb;
begin
 perform nm_add_business('server',jsonb_build_object('name','Shop','owner_email','a@example.com','retell_agent_id','a','access_key_sha256',nm_hash(k)));
 perform nm_save_call('server','a','{"retell_call_id":"one"}');
 perform nm_save_call('server','a','{"retell_call_id":"one"}');
 if jsonb_array_length(nm_dashboard(k,30)->'calls')<>1 then raise exception 'duplicate'; end if;
 c:=nm_dashboard(k,30)->'calls'->0;
 a:=(c->>'id')::uuid;
 p:=c||'{"outcome":"Paid","cents":12000}'::jsonb;
 if zl_outcome('stranger',a,p) or nm_dashboard('stranger',30) is not null then raise exception 'wrong key'; end if;
 if not zl_outcome(k,a,p) then raise exception 'missing update'; end if;
 if zl_outcome(k,a,p) then raise exception 'stale update'; end if;
 if (nm_dashboard(k,30)->'calls'->0->>'cents')::int<>12000 then raise exception 'wrong amount'; end if;
 if not zl_rules('server',k,'{}','{"enabled":true,"limit":3,"interval":1}') then raise exception 'config';end if;
 perform zl_worker('server','list','{}');
 perform zl_worker('server','calls',jsonb_build_object('business',(select business_id from nm_calls where id=a)));
 update nm_calls set outcome='Invoiced',consent_at=now() where id=a;
 p:=jsonb_build_object('id',a,'version',(select changed from nm_calls where id=a),'rules',nm_dashboard(k,30)->'business'->'rules','phone','15551111111');
 if zl_worker('server','claim',p)<>'true' then raise exception 'claim';end if;
 if zl_worker('server','claim',p)<>'false' then raise exception 'duplicate claim';end if;
 perform zl_worker('server','stop',p);
 update nm_calls set last_sent=null where id=a;
 if zl_worker('server','claim',p)<>'false' then raise exception 'stop';end if;
end $$;
rollback;
