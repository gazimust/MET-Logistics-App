import { query } from "./db.js";

// Normalise a UK registration for comparison: uppercase, strip spaces/punctuation.
export function normReg(reg) {
  return String(reg || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

async function allRecords(entity) {
  const { rows } = await query(`SELECT data FROM records WHERE entity=$1`, [entity]);
  return rows.map((r) => r.data);
}

/**
 * Find the driver assigned to a vehicle on a given date, using the
 * VehicleAssignmentHistory event log. The active assignment on date D is the
 * most recent "assigned" event for that registration at or before D, provided
 * no later unassign/reassign event supersedes it before D.
 */
export async function findDriverForVehicleOnDate(registration, isoDate) {
  const target = normReg(registration);
  if (!target) return null;
  const when = isoDate ? Date.parse(isoDate) : Date.now();
  const history = (await allRecords("VehicleAssignmentHistory"))
    .filter((h) => normReg(h.vehicle_registration) === target)
    .map((h) => ({ ...h, _t: Date.parse(h.assigned_at || h.created_date || 0) }))
    .filter((h) => !isNaN(h._t) && h._t <= when + 24 * 3600 * 1000) // allow same-day
    .sort((a, b) => b._t - a._t);

  for (const ev of history) {
    const action = (ev.action_type || "assigned").toLowerCase();
    if (action.includes("unassign") || action.includes("removed")) return null; // vehicle was free
    // "assigned" (or reassigned) → this driver held it
    return {
      driver_id: ev.driver_id || null,
      driver_name: ev.driver_name || null,
      assigned_at: ev.assigned_at,
      vehicle_registration: ev.vehicle_registration,
      match_basis: "vehicle_assignment_history",
    };
  }

  // Fallback: current assignment on the Vehicle record.
  const vehicle = (await allRecords("Vehicle")).find((v) => normReg(v.registration) === target);
  if (vehicle && (vehicle.assigned_driver_id || vehicle.driver_assigned)) {
    return {
      driver_id: vehicle.assigned_driver_id || null,
      driver_name: vehicle.driver_assigned || null,
      assigned_at: null,
      vehicle_registration: vehicle.registration,
      match_basis: "vehicle_current_assignment",
    };
  }
  return null;
}

/** Resolve a vehicle record by registration (for vehicle_id linkage). */
export async function findVehicleByReg(registration) {
  const target = normReg(registration);
  return (await allRecords("Vehicle")).find((v) => normReg(v.registration) === target) || null;
}
