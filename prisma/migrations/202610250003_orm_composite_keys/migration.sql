-- Redundant unique composites expose SQL one-to-one identity to Prisma introspection.
ALTER TABLE "Reservation" ADD UNIQUE(id,original_revision_id);
ALTER TABLE "Transfer" ADD UNIQUE(reservation_id,reservation_revision_id);
