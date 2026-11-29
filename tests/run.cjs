// Absolute preload path remains valid after runner tests change into fixture checkouts.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const guard = path.join(__dirname, 'no_network.cjs');
for (const suite of ['regression.cjs', 'acceptance.cjs', 'safety_acceptance.cjs','hardening_extra.cjs','verified_window.cjs','stop_budget.cjs','campaign_volume.cjs','campaign_period.cjs','dead_grid_safety.cjs','auto_exits.cjs','live_risk.cjs','trail_retry.cjs','trail_concurrency.cjs','trail_retry_growth.cjs','position_ref.cjs','trail_status.cjs','trail_actor_guard.cjs','trail_auto_cleanup.cjs','observe_position_ref.cjs','trail_act_entry.cjs','stop_owner.cjs','auto_ui.cjs','drawdown_ui.cjs','grid_age.cjs','ego_space.cjs','browser_alignment.cjs','pending_create_recovery.cjs','ordinary_trail_recovery.cjs','ordinary_stop_recovery.cjs','unbound_grid_recovery.cjs','review_guard_recovery.cjs','pending_store_concurrency.cjs','collector_pages.cjs','ops_history.cjs','ops_upload_batching.cjs','history_audit.cjs','position_roi.cjs','infeasible_gate.cjs','grid_direction.cjs','direction_watch.cjs','cloud_sync.cjs','direction_ack_due.cjs','dashboard_safety_upload.cjs','cloud_direction_protocol.cjs','chain_snapshot.cjs','xmr_observation.cjs','sentinel_throttle.cjs','trail_window_research.cjs']) {
  const r = spawnSync(process.execPath, [path.join(__dirname, suite)], {
    stdio: 'inherit', env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(guard)}` }, timeout: 90000,
  });
  if (r.status !== 0) process.exit(r.status || 1);
}
