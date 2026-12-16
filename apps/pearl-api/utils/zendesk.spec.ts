import { generateZendeskTicketInfo } from './zendesk';

describe('generateZendeskTicketInfo', () => {
  const base = { email: 'user@example.com', subject: 'Subject', description: 'Description' };

  it('sets exactly the fixed tags', () => {
    expect(generateZendeskTicketInfo(base).ticket.tags).toEqual(['pearl', 'support', 'pearl-api']);
  });

  it('ignores tags a caller smuggles in', () => {
    const params = { ...base, tags: ['cs_person_requested'] } as Parameters<
      typeof generateZendeskTicketInfo
    >[0];

    expect(generateZendeskTicketInfo(params).ticket.tags).toEqual([
      'pearl',
      'support',
      'pearl-api',
    ]);
  });
});
