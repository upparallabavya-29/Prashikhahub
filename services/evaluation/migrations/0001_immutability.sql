-- Keys, releases, scores and published results are history: the database itself refuses to edit or delete them.
CREATE FUNCTION forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'rows in % are never changed or deleted', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER answer_keys_immutable BEFORE UPDATE OR DELETE ON answer_keys FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER key_releases_immutable BEFORE UPDATE OR DELETE ON key_releases FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER key_release_items_immutable BEFORE UPDATE OR DELETE ON key_release_items FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER scores_immutable BEFORE UPDATE OR DELETE ON scores FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER release_stats_immutable BEFORE UPDATE OR DELETE ON release_stats FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER revision_explanations_immutable BEFORE UPDATE OR DELETE ON revision_explanations FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER audit_log_immutable BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
-- A result row is written once; the only later change allowed is giving it its rank, once.
CREATE FUNCTION release_results_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'release results are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.rank IS NOT NULL OR (to_jsonb(NEW) - 'rank') IS DISTINCT FROM (to_jsonb(OLD) - 'rank') THEN
    RAISE EXCEPTION 'release results are never changed once ranked' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER release_results_immutable BEFORE UPDATE OR DELETE ON release_results FOR EACH ROW EXECUTE FUNCTION release_results_guard();
--> statement-breakpoint
-- A revision keeps its reason and release forever; only the announcement progress moves.
CREATE FUNCTION result_revisions_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'result revisions are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (to_jsonb(NEW) - 'emit_cursor' - 'emit_done') IS DISTINCT FROM (to_jsonb(OLD) - 'emit_cursor' - 'emit_done') THEN
    RAISE EXCEPTION 'result revisions are never changed' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER result_revisions_immutable BEFORE UPDATE OR DELETE ON result_revisions FOR EACH ROW EXECUTE FUNCTION result_revisions_guard();
