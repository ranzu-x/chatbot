export class SlotUnavailableError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

/** Apply a booking transition inside the caller's transaction. */
export async function allocateAppointmentSlot(conn, agencyId, previous, next) {
  const previousSlot = previous?.slot_id ? Number(previous.slot_id) : null;
  const nextSlot = next?.slot_id ? Number(next.slot_id) : null;
  if (next?.slot_id && (!Number.isSafeInteger(nextSlot) || nextSlot < 1)) {
    throw new SlotUnavailableError("Invalid appointment slot", 400);
  }
  const release = previous?.status !== "cancelled" ? previousSlot : null;
  const reserve = next?.status !== "cancelled" ? nextSlot : null;
  const ids = [...new Set([release, nextSlot].filter(Boolean))].sort((a, b) => a - b);
  const slots = new Map();
  for (const id of ids) {
    const [[slot]] = await conn.query(
      "SELECT id, staff_id, slot_date, start_time, is_active, booked_count, max_capacity FROM appointment_slots WHERE agency_id = ? AND id = ? FOR UPDATE",
      [agencyId, id]
    );
    if (slot) slots.set(id, slot);
  }
  const destination = slots.get(nextSlot);
  if (nextSlot && !destination) throw new SlotUnavailableError("Appointment slot not found", 404);

  if (reserve && reserve !== release) {
    // A locking read sees holds committed while this booking waited for the slot.
    const [holds] = await conn.query(
      "SELECT id FROM appointment_slot_holds WHERE slot_id = ? AND status = 'ACTIVE' AND expires_at > NOW() FOR UPDATE",
      [reserve]
    );
    if (!destination.is_active || Number(destination.booked_count) + holds.length >= Number(destination.max_capacity)) {
      throw new SlotUnavailableError("Selected time slot is no longer available");
    }
    await conn.query("UPDATE appointment_slots SET booked_count = booked_count + 1 WHERE agency_id = ? AND id = ?", [agencyId, reserve]);
  }
  if (release && release !== reserve && slots.has(release)) {
    await conn.query("UPDATE appointment_slots SET booked_count = GREATEST(0, booked_count - 1) WHERE agency_id = ? AND id = ?", [agencyId, release]);
  }
  return destination;
}
