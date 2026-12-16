import type { ReactNode } from 'react';

/**
 * Case study page: a governed gateway that lets developers' AI coding tools reach foundation models
 * on Amazon Bedrock. Drawn as a generic reference design: no organisation, account, people or cost figures.
 */
export function AiGateway() {
  return (
    <div className="arch">
      <section className="arch-card gw-intro">
        <h3>Case study · AI governance gateway on AWS</h3>
        <p>
          A self-hosted gateway that puts every developer&apos;s AI coding assistant behind one controlled entry point: each person gets their own key and
          budget, prompts are checked for personal data and secrets before they leave, every call is audited, and traffic reaches the models through the
          cloud provider in the same region as the developers. This is a de-identified reference version of a design I built; names, accounts and figures
          are left out.
        </p>
      </section>

      <figure className="arch-figure">
        <svg viewBox="0 0 1200 660" role="img" aria-label="AI governance gateway architecture diagram">
          <defs>
            <marker id="gw-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" className="arch-arrowhead" />
            </marker>
          </defs>

          {/* One regional site */}
          <rect x={200} y={16} width={760} height={470} rx={14} className="arch-frame" />
          <text x={218} y={42} className="arch-frame-label">
            AWS region · one site per developer region (data stays in-region)
          </text>
          <text x={218} y={62} className="arch-note">
            EC2 + docker compose · encrypted disk · zero inbound rules (SSM only) · IAM role, no static keys
          </text>

          <Box x={10} y={170} w={160} h={150} title="Developers" tone="robot">
            <tspan x={90} dy={24}>AI coding assistant</tspan>
            <tspan x={90} dy={16}>(CLI / IDE) or the</tspan>
            <tspan x={90} dy={16}>web chat UI; one</tspan>
            <tspan x={90} dy={16}>virtual key per person</tspan>
          </Box>

          <Box x={235} y={105} w={240} h={150} title="LLM proxy (LiteLLM)" tone="backend">
            <tspan x={355} dy={24}>OpenAI-compatible API</tspan>
            <tspan x={355} dy={17}>→ Bedrock Converse</tspan>
            <tspan x={355} dy={17}>model allow-list per team</tspan>
            <tspan x={355} dy={17}>virtual keys, budgets,</tspan>
            <tspan x={355} dy={17}>rate limits</tspan>
          </Box>

          <Box x={235} y={290} w={240} h={130} title="Guardrails (pre-call)" tone="broker">
            <tspan x={355} dy={24}>personal data detected and</tspan>
            <tspan x={355} dy={17}>masked (Presidio)</tspan>
            <tspan x={355} dy={17}>secrets / credentials blocked</tspan>
            <tspan x={355} dy={17}>repository policy checks</tspan>
          </Box>

          <Box x={520} y={105} w={200} h={110} title="PostgreSQL" tone="store">
            <tspan x={620} dy={24}>keys, teams, budgets</tspan>
            <tspan x={620} dy={17}>spend per call</tspan>
            <tspan x={620} dy={17}>(user, model, tokens)</tspan>
          </Box>

          <Box x={520} y={250} w={200} h={100} title="Admin dashboard" tone="edge">
            <tspan x={620} dy={24}>usage and cost by</tspan>
            <tspan x={620} dy={17}>person, team, model</tspan>
          </Box>

          <Box x={760} y={105} w={180} h={110} title="Secrets" tone="store">
            <tspan x={850} dy={24}>SSM Parameter Store</tspan>
            <tspan x={850} dy={17}>(SecureString), read</tspan>
            <tspan x={850} dy={17}>by the instance role</tspan>
          </Box>

          <Box x={760} y={290} w={180} h={130} title="Audit & reports" tone="store">
            <tspan x={850} dy={24}>CloudWatch audit log</tspan>
            <tspan x={850} dy={17}>S3 spend snapshots</tspan>
            <tspan x={850} dy={17}>weekly usage report</tspan>
            <tspan x={850} dy={17}>backups, budget alerts</tspan>
          </Box>

          <Box x={1010} y={150} w={180} h={150} title="Amazon Bedrock" tone="robot">
            <tspan x={1100} dy={24}>foundation models</tspan>
            <tspan x={1100} dy={17}>called at the runtime</tspan>
            <tspan x={1100} dy={17}>endpoint in the same</tspan>
            <tspan x={1100} dy={17}>region as the site</tspan>
          </Box>

          {/* developer → proxy through the SSM tunnel */}
          <Arrow d="M170,230 C200,230 205,180 235,180" />
          <Label x={202} y={262}>SSM tunnel</Label>
          <Label x={202} y={276}>localhost</Label>
          {/* proxy ↔ guardrails */}
          <Arrow d="M355,255 L355,290" both />
          {/* proxy → db, dashboard reads db */}
          <Arrow d="M475,160 L520,160" />
          <Arrow d="M620,250 L620,215" />
          {/* proxy → bedrock, above the boxes */}
          <Arrow d="M355,105 L355,84 L1100,84 L1100,150" />
          <Label x={1000} y={77}>HTTPS · IAM role · in-region</Label>
          {/* proxy → audit, below the boxes */}
          <Arrow d="M475,235 L497,235 L497,462 L850,462 L850,420" />
          <Label x={680} y={455}>every call logged</Label>

          <g className="arch-legend" transform="translate(20,530)">
            <text className="arch-legend-title">Request path</text>
            <text y={20}>1. assistant sends the request to localhost, carried by the SSM tunnel</text>
            <text y={38}>2. proxy checks the key, model allow-list and budget</text>
            <text y={56}>3. guardrails mask personal data and block secrets</text>
            <text y={74}>4. call goes to Bedrock in-region; spend and audit are written</text>
          </g>
          <g className="arch-legend" transform="translate(620,530)">
            <text className="arch-legend-title">Why it is built this way</text>
            <text y={20}>no open ports: nothing to scan or attack from the internet</text>
            <text y={38}>one key per person: usage, limits and revocation are per person</text>
            <text y={56}>one site per region: prompts stay close to the people writing them</text>
            <text y={74}>same stack in every region: one template, deployed three times</text>
          </g>
        </svg>
      </figure>

      <section className="arch-cards">
        <Card title="Identity and cost control">
          Developers never hold cloud credentials. Each gets a virtual key from the proxy, tied to a team, a model allow-list, a monthly budget and a rate
          limit. A key can be revoked on its own, and the dashboard shows spend by person, team and model.
        </Card>
        <Card title="Data protection">
          Before a prompt leaves the site, a guardrail finds personal data (names, emails, phone numbers and similar) and masks it, and another one
          rejects prompts that contain credentials. Each site calls the model endpoint of its own region.
        </Card>
        <Card title="Audit">
          Every request is logged with who, when, which model and how many tokens; spend is snapshotted to S3 so the record survives the instance. A
          weekly report goes to the people who own the budget.
        </Card>
        <Card title="The trade-off worth discussing">
          A cross-region (global) inference profile is cheaper and has more capacity, but the provider decides where inference runs. A regional model id
          pins the location but may cost more or not exist in that region. Which one is right depends on how strict the data-residency rule is.
        </Card>
      </section>
    </div>
  );
}

function Box({ x, y, w, h, title, tone, children }: { x: number; y: number; w: number; h: number; title: string; tone: string; children: ReactNode }) {
  return (
    <g className={`arch-box arch-${tone}`}>
      <rect x={x} y={y} width={w} height={h} rx={10} />
      <text x={x + w / 2} y={y + 22} className="arch-title" textAnchor="middle">
        {title}
      </text>
      <text x={x + w / 2} y={y + 22} className="arch-body" textAnchor="middle">
        {children}
      </text>
    </g>
  );
}

function Arrow({ d, both = false }: { d: string; both?: boolean }) {
  return <path d={d} className="arch-arrow" markerEnd="url(#gw-arrow)" markerStart={both ? 'url(#gw-arrow)' : undefined} />;
}

function Label({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  return (
    <text x={x} y={y} className="arch-label" textAnchor="middle">
      {children}
    </text>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="arch-card">
      <h3>{title}</h3>
      <p>{children}</p>
    </article>
  );
}
