import { MAX_TIMEZONE_CHARS } from '../limit';
import { Tool, ToolDefinition, toolArguments } from './interface';
import { isString } from '../type-guards';

export class CurrentTimeTool implements Tool {
  public readonly definition: ToolDefinition = {
    type: 'function',
    name: 'current_time',
    description: 'Get the actual current time, date, and weekday in an IANA timezone, e.g. America/Los_Angeles. Pass null for server-local time.',
    parameters: {
      type: 'object',
      properties: { timezone: { type: ['string', 'null'] } },
      required: ['timezone'],
      additionalProperties: false
    },
    strict: true
  };

  public execute(args: unknown): Promise<unknown> {
    const values = toolArguments(args, ['timezone']);
    const timezone = values.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!isString(timezone) || !timezone.trim() || timezone.length > MAX_TIMEZONE_CHARS) {
      throw new Error('timezone must be an IANA timezone string or null.');
    }
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      dateStyle: 'full',
      timeStyle: 'long'
    });
    const now = new Date();
    return Promise.resolve({
      timezone: formatter.resolvedOptions().timeZone,
      local: formatter.format(now),
      utc: now.toISOString(),
      unixMilliseconds: now.getTime()
    });
  }
}
