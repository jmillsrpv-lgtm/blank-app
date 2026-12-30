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
end $$;
rollback;
