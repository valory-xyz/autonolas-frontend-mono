/**
 * What Zendesk answers to an anonymous `POST /api/v2/requests`. An accepted request carries
 * `request.id`; one Zendesk holds for email confirmation may carry `suspended_ticket.id` instead.
 */
export type ZendeskCreateRequestResponse = {
  request?: { id?: unknown };
  suspended_ticket?: { id?: unknown };
};

/** What `create-ticket` returns. Installed Pearl versions read `ticket.id`. */
export type CreateTicketResponse = {
  ticket: { id: number };
};
