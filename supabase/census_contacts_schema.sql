-- census_contacts — full FMCSA Company Census (az4n-8mr2) mirror
-- Loaded nightly by refreshCensusContacts (daily-loads.js).
-- Pre-normalized columns enable indexed chameleon linkage searches
-- without any live Socrata queries during vetting.
--
-- Run this once in the Supabase SQL editor.

CREATE TABLE IF NOT EXISTS census_contacts (
  dot_number         bigint PRIMARY KEY,
  legal_name         text,
  status_code        text,       -- A/I/P
  safety_rating      text,
  mcs150_date        text,
  -- Raw contact values (for display, contact snapshot, fmcsaRegisteredEmail/Phone/Address)
  phone              text,
  email_address      text,
  phy_street         text,
  phy_city           text,
  phy_state          text,
  company_officer_1  text,
  company_officer_2  text,
  -- Pre-normalized for indexed linkage searches
  phone_norm         text,       -- digits only
  email_norm         text,       -- UPPER + trimmed + collapsed spaces
  street_norm        text,       -- UPPER + trimmed + collapsed spaces
  city_norm          text,       -- UPPER + trimmed + collapsed spaces
  officer_1_norm     text,       -- UPPER + trimmed + collapsed spaces
  officer_2_norm     text,       -- UPPER + trimmed + collapsed spaces
  loaded_at          timestamptz NOT NULL DEFAULT now()
);

-- Indexes for chameleon linkage searches (partial: skip empty values)
CREATE INDEX IF NOT EXISTS idx_cc_phone_norm
  ON census_contacts (phone_norm) WHERE phone_norm IS NOT NULL AND phone_norm != '';
CREATE INDEX IF NOT EXISTS idx_cc_email_norm
  ON census_contacts (email_norm) WHERE email_norm IS NOT NULL AND email_norm != '';
CREATE INDEX IF NOT EXISTS idx_cc_address
  ON census_contacts (street_norm, city_norm, phy_state)
  WHERE street_norm IS NOT NULL AND street_norm != '';
CREATE INDEX IF NOT EXISTS idx_cc_officer1
  ON census_contacts (officer_1_norm) WHERE officer_1_norm IS NOT NULL AND officer_1_norm != '';
CREATE INDEX IF NOT EXISTS idx_cc_officer2
  ON census_contacts (officer_2_norm) WHERE officer_2_norm IS NOT NULL AND officer_2_norm != '';
