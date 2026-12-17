import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Test-only provider: turns a JSON prompt into one scripted batch of calls.
export default function scripted(pi: ExtensionAPI) {
  const fake = fauxProvider({ provider: 'scripted', models: [{ id: 'local' }] });
  pi.registerProvider('scripted', {
    baseUrl: 'http://localhost.invalid', apiKey: 'test-only', api: fake.api,
    models: fake.models, streamSimple: fake.provider.streamSimple,
  });
  pi.on('input', event => {
    const calls: [string, Parameters<typeof fauxToolCall>[1]][] = JSON.parse(event.text);
    fake.appendResponses([
      fauxAssistantMessage(calls.map(([name, args]) => fauxToolCall(name, args)), { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ]);
  });
}
