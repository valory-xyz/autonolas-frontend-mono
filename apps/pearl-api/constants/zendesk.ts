export const ZENDESK_CONFIG = {
  SUBDOMAIN: process.env.ZENDESK_SUBDOMAIN,
  API_TOKEN: process.env.ZENDESK_API_TOKEN,
  API_EMAIL: process.env.ZENDESK_API_EMAIL,
};

export const ZENDESK_BASE_URL = `https://${ZENDESK_CONFIG.SUBDOMAIN}.zendesk.com`;

export const ZENDESK_MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50MB

/** Never taken from the caller: PSA routes on ticket tags. */
export const ZENDESK_TICKET_TAGS = ['pearl', 'support', 'pearl-api'] as const;

export const ZENDESK_SUBJECT_MAX_CHARS = 100;
export const ZENDESK_DESCRIPTION_MAX_CHARS = 2000;
