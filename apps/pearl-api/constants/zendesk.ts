export const ZENDESK_CONFIG = {
  SUBDOMAIN: process.env.ZENDESK_SUBDOMAIN,
};

export const ZENDESK_BASE_URL = `https://${ZENDESK_CONFIG.SUBDOMAIN}.zendesk.com`;

export const ZENDESK_MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50MB

export const ZENDESK_SUBJECT_MAX_CHARS = 100;
export const ZENDESK_DESCRIPTION_MAX_CHARS = 2000;
