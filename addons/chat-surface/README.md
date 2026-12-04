# Chat surface

Removes internal inherited-history and context-injection notices from the conversation using the stock keyed-slot API. User messages, answers, tools, Session logs and model context remain owned by the unchanged Core. The Context tab remains available.

Requires DSH0.2.19. A priority -100 blank renderer shadows only `context` and `inherited-history`; unloading restores the stock components. No Core files are replaced.

Build: `npm run build`. Test against a published installation: `DSH_RUNTIME=/path/to/runtime npm test`. Package with `npm pack --ignore-scripts`.
