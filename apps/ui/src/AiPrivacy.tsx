/**
 * AI & data privacy page: exactly what the AI features send to the model
 * provider, what never leaves the deployment, and the self-hosting option.
 * Linked from the acknowledgement dialog; the facts here mirror the agent
 * implementations in apps/server/src/agent/.
 */

import { AiInfo } from "./api.js"
import { aiProviderName } from "./aiAck.js"

/** Props for the AI privacy page. */
interface AiPrivacyProps {
  /** The deployment's AI wiring, from /api/me */
  ai: AiInfo
}

/** Static explainer of how the AI features handle data. */
export function AiPrivacy({ ai }: AiPrivacyProps) {
  const provider = aiProviderName()
  return (
    <main className="list-page ai-privacy">
      <h1>{T`AI and Data Privacy`}</h1>

      <p>
        {T`Three features of this platform use a large language model: the integration designer, Explore (questions about the data), and the dashboard builder. Everything else - scheduled ingestion runs, webhooks, maps, tables, dashboards being viewed - involves no model and sends nothing anywhere.`}
      </p>

      <h2>{T`Where the model runs`}</h2>
      <p>
        {ai.provider === null
          ? T`No model is configured on this deployment, so the AI features are disabled and no data is sent to any model provider.`
          : ai.provider === "custom"
            ? T`This deployment is configured to use its own model endpoint, operated by your administrator. AI requests go to that endpoint, not to an external provider.`
            : ai.provider === "openrouter"
              ? T`This deployment uses OpenRouter, a service that passes each AI request to a company that hosts the model, such as Amazon Bedrock or Google Vertex. Requests travel over an encrypted connection.`
              : T`This deployment uses ${provider} as its model provider. AI requests are sent to ${provider}'s API over an encrypted connection and processed there to generate responses. Retention and training commitments are governed by the provider's API terms; major providers do not use API traffic to train models by default.`}
      </p>

      {ai.provider === "openrouter" && (
        <>
          <h2>{T`Zero data retention and no training`}</h2>
          {ai.zdr ? (
            <p>
              {T`Zero data retention is on. Every request tells OpenRouter to use only model hosts that do not store prompts or answers after the answer is sent, and to refuse any host that may keep or train on the data. If no such host is available, the request fails rather than going elsewhere. Hosts that do not keep the data cannot train on it.`}
            </p>
          ) : (
            <p>
              {T`Zero data retention is turned off on this deployment, so the model host's own retention terms apply. Requests still refuse hosts that may train on the data, unless an administrator has changed that too.`}
            </p>
          )}
          <h3>{T`What OpenRouter still keeps`}</h3>
          <ul>
            <li>{T`request metadata: the time, the model, the host used, token counts and cost. OpenRouter does not say how long it keeps this.`}</li>
            <li>{T`account and billing records, which may be held in the United States.`}</li>
            <li>{T`content flagged by its screening for child sexual abuse material. OpenRouter screens all requests, zero retention ones included, and may keep flagged content.`}</li>
          </ul>
          <p>
            {T`OpenRouter keeps no prompt text itself as long as prompt logging stays off in the account settings, which is the default. The account owner should also turn on zero data retention for all models and the training opt-out there, so the protection does not depend on this platform alone.`}
          </p>
          <h3>{T`Prompt caching`}</h3>
          <p>
            {T`Some hosts can hold the start of a conversation for up to an hour so the next step costs less. While zero data retention is on, this platform does not ask hosts to do this, unless an administrator allows it, because it is not confirmed that every zero retention host treats a one hour cache as keeping no data. Caching that a host does briefly in memory without being asked is treated by OpenRouter as consistent with zero retention.`}
          </p>
        </>
      )}

      <h2>{T`What is sent, and when`}</h2>
      <p>{T`Data is sent only while a person is actively using an AI feature. One request can include:`}</p>
      <ul>
        <li>{T`the questions and messages you type`}</li>
        <li>{T`the data schema: table and column names, descriptions, and the deployment's area of interest`}</li>
        <li>{T`sample rows: a few rows from files you upload to the designer, and samples of the rows that queries return`}</li>
        <li>{T`SQL the model writes, integration code, and log output from runs the designer starts while building or testing an integration`}</li>
      </ul>
      <p>
        {T`Do not upload files with personal data, such as names, phone numbers or household locations, to an AI feature unless the data owner has agreed.`}
      </p>

      <h2>{T`What is never sent`}</h2>
      <ul>
        <li>{T`stored secret values (API keys, source credentials): they are encrypted at rest, write-only, and the agents can only reference them by name`}</li>
        <li>{T`user accounts and passwords`}</li>
        <li>{T`raster imagery files: the model sees derived statistics and log lines, not the pixels`}</li>
        <li>{T`anything from scheduled runs: cron and webhook ingestion never contacts the model provider`}</li>
      </ul>

      <h2>{T`Controls`}</h2>
      <ul>
        <li>{T`The AI features are off unless an administrator configures a model provider; a deployment without one runs fully AI-free.`}</li>
        <li>{T`With an external provider configured, each user must accept a one-time notice before their first AI use; the acceptance is recorded.`}</li>
        <li>{T`Administrators can instead point the platform at a self-hosted, OpenAI-compatible model endpoint so AI requests never leave their own infrastructure.`}</li>
        <li>{T`Every model call is logged for administrators: the time, the user, the feature, the model and host, token counts, cost, whether zero retention was requested, and whether it worked. The log holds no prompt or answer text.`}</li>
        <li>{T`The provider's API key stays on the server. Administrators can see whether a key is set, but nobody can read it back.`}</li>
      </ul>
    </main>
  )
}
