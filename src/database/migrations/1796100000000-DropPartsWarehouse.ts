import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * FixHome no longer stocks, quotes, delivers or takes back spare parts. The app handles labor money
 * only; parts are agreed and paid between customer and technician outside it (team + advisor, 2026-12-10).
 *
 * Kept on purpose, so old invoices, quotes and warranty claims still read: invoices.{fixhome_parts_total,
 * technician_parts_total, shipping_*}, invoice_items.part_*, quotation_items / additional_cost_items part_*
 * (including part_catalog_id, now a plain uuid), platform_dues.fixhome_parts_total_snapshot, warranty_visits.faulty_*.
 */
export class DropPartsWarehouse1796100000000 implements MigrationInterface {
  name = 'DropPartsWarehouse1796100000000';

  async up(q: QueryRunner): Promise<void> {
    // Paid invoices with FixHome parts/shipping and no wallet settlement are only reported: the invoice rows keep
    // their parts/shipping columns (they are not dropped), so the amounts stay on record for manual settlement.
    await q.query(`DO $$ DECLARE n int; BEGIN
      SELECT count(*) INTO n FROM invoices WHERE payment_status::text = 'paid' AND (fixhome_parts_total > 0 OR shipping_fee > 0)
        AND NOT EXISTS (SELECT 1 FROM wallet_transactions t WHERE t.reference_type = 'SERVICE_ORDER' AND t.reference_id = service_order_id::text);
      IF n > 0 THEN RAISE WARNING '% paid invoice(s) with FixHome parts or shipping have no wallet settlement; settle by hand from invoices.fixhome_parts_total', n; END IF;
    END $$`);

    // 1. Guards on core tables (invoices, service_orders, technician_assignments, additional costs, system_configs,
    //    audit_logs) call these functions. DROP ... CASCADE removes those triggers with them.
    await q.query(`DO $$ DECLARE r record; BEGIN
      FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
        WHERE p.pronamespace = current_schema()::regnamespace
          AND (p.proname LIKE 'w3\\_%' OR p.proname IN (
            'delivery_command_guard', 'delivery_consent_append_only', 'delivery_consent_journal_complete',
            'delivery_consent_scope_matches', 'delivery_consent_session_guard', 'delivery_evidence_scope_guard',
            'fixhome_notify_part_change', 'guard_w3_delivery_cohort', 'guard_w3_delivery_event',
            'guard_w3_delivery_legacy_mutation', 'guard_w3_delivery_movement', 'prevent_part_return_violation_delete',
            'prevent_stock_movement_mutation', 'protect_part_custody', 'protect_part_custody_activation',
            'protect_part_custody_ledger', 'protect_part_return_tracking_mode', 'protect_w3_physical_history'))
      LOOP EXECUTE 'DROP FUNCTION ' || r.sig || ' CASCADE'; END LOOP;
    END $$`);

    // 2. Columns on core tables that only the delivery flow used.
    await q.query(`ALTER TABLE additional_cost_requests DROP COLUMN IF EXISTS fulfillment_method, DROP COLUMN IF EXISTS shipping_fee`);

    // 3. Tables. CASCADE also drops the foreign keys other tables hold on them.
    await q.query(`DROP TABLE IF EXISTS
      part_custody_payouts, part_custody_entries, part_custody_activation, part_custodies,
      part_return_violations, part_return_requests,
      part_request_warehouse_allocations, part_request_items, part_requests,
      warehouse_delivery_movements, warehouse_delivery_events, warehouse_delivery_gate, warehouse_delivery_cohorts,
      warehouse_fulfillment_movements, warehouse_fulfillment_commands,
      delivery_operation_evidence, delivery_evidence_records, delivery_shipping_proposals, delivery_fee_terms,
      delivery_consent_commands, delivery_consent_sessions,
      w3_deduction_preparations, w3_order_commission_snapshots, w3_commission_config_versions,
      w3_delivery_policy_previews, w3_delivery_policy_versions,
      stock_movements, warehouse_stock, warehouses, fixhome_parts, part_catalog
      CASCADE`);

    // 4. Enum types that belonged to those tables (part_source / part_warranty_option stay: old lines use them).
    await q.query(`DROP TYPE IF EXISTS part_request_status_enum, part_request_type_enum, part_usage_status_enum,
      fulfillment_method_enum, stock_movement_kind, warehouse_status`);

    await q.query(`DROP FUNCTION IF EXISTS guard_w3_delivery_event_closed() CASCADE`);
    await q.query(`DROP FUNCTION IF EXISTS guard_w3_delivery_movement_closed() CASCADE`);

    // 5. Settings nobody reads any more.
    await q.query(`DELETE FROM system_configs WHERE key LIKE 'part\\_return.%' OR key LIKE 'warranty.faulty\\_return%'
      OR key LIKE 'w3.%'`);
  }

  async down(): Promise<void> {
    throw new Error('DropPartsWarehouse is irreversible; restore a database backup (db_backup/) instead');
  }
}
