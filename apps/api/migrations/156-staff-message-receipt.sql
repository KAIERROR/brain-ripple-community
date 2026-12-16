ALTER TABLE staff_messages ADD COLUMN receipt boolean NOT NULL DEFAULT false;
ALTER TABLE staff_messages ADD CONSTRAINT staff_messages_receipt CHECK (NOT receipt OR role = 'staff');
