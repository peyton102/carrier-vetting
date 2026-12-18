-- Migration: add contract-only and broker authority action columns
-- Run after tenant_settings table exists (tenant_settings_schema.sql)

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS contract_only_action    text NOT NULL DEFAULT 'reject',
  ADD COLUMN IF NOT EXISTS broker_authority_action  text NOT NULL DEFAULT 'reject';

-- Set precision-transportation and test-brokerage to reject (matches new defaults)
UPDATE tenant_settings
SET contract_only_action   = 'reject',
    broker_authority_action = 'reject'
WHERE tenant_slug IN ('precision-transportation', 'test-brokerage');
