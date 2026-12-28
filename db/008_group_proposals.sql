-- Agents can propose a group. A person creates it, or doesn't.
ALTER TABLE approvals DROP CONSTRAINT approvals_type_check, ADD CONSTRAINT approvals_type_check CHECK (type IN ('relay','action','group'));
