const empty = { type: 'object', additionalProperties: false };
module.exports = {
  id: 'usage-panel.history',
  methods: {
    claude: { input: { type: 'object', properties: { requests: { type: 'array', items: { type: 'object' } } },
      required: ['requests'], additionalProperties: false }, output: { type: 'object' } },
    legacy: { input: { type: 'object', properties: { archive: { type: 'boolean' } }, required: ['archive'], additionalProperties: false },
      output: { type: 'object' } },
    receipts: { input: { type: 'object', properties: { sessionID: { type: 'string' }, directory: { type: 'string' } },
      required: ['sessionID', 'directory'], additionalProperties: false }, output: { type: 'object' } },
    attachment: { input: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      output: { type: 'object', properties: { name: { type: 'string' }, mime: { type: 'string' }, data: { type: 'string' } }, required: ['name', 'mime', 'data'] } },
    limits: { input: empty, output: { type: 'object' } },
    kept: { input: { type: 'object', properties: { except: { type: 'array', items: { type: 'string' } } }, required: ['except'], additionalProperties: false },
      output: { type: 'object' } },
    keep: { input: { type: 'object', properties: { info: { type: 'object' }, messages: { type: 'array', items: { type: 'object' } },
      requests: { type: 'array', items: { type: 'object' } } }, required: ['info', 'messages', 'requests'], additionalProperties: false },
      output: { type: 'object' } },
  },
  // `kept` is when the server last wrote a new name into a saved copy of a thread.
  events: { updated: { schema: { type: 'object', properties: { kept: { type: 'integer' } }, additionalProperties: false } } },
};
