import { useEffect, useState } from 'react';
import type { BriefReadiness, CodingBrief, SynthesisResult, SynthesisStatus } from '../../types/counsel';

// Final pipeline stage: shows the coding-agent prompt that prompt-synthesize
// writes from the board's output. Copy, download, edit and regenerate.

interface CodingPromptPanelProps {
  status: SynthesisStatus;
  reviewerNames: Record<string, string>;
  runId: number;
  startedAt: number | null;
  result: SynthesisResult | null;
  error: string;
  onRegenerate: () => void;
}

const READINESS_META: Record<BriefReadiness, { label: string; color: string; bg: string }> = {
  ready: { label: 'READY TO BUILD', color: '#4ade80', bg: 'rgba(74,222,128,0.1)' },
  ready_with_assumptions: { label: 'READY WITH ASSUMPTIONS', color: '#fbbf24', bg: 'rgba(251,191,36,0.1)' },
  blocked: { label: 'BLOCKED', color: '#f87171', bg: 'rgba(248,113,113,0.1)' },
  investigation_only: { label: 'INVESTIGATE ONLY', color: '#f87171', bg: 'rgba(248,113,113,0.1)' },
};

const ACCENT = '#818cf8';

const KEYFRAMES = `
@keyframes cpp-spin { to { transform: rotate(360deg); } }
`;

// ─── Helpers ────────────────────────────────────────────────────────────────

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
}

function downloadMarkdown(text: string, title: string): void {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'brief';
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `coding-prompt-${slug}.md`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// ─── Shared pieces ──────────────────────────────────────────────────────────

const cardStyle: React.CSSProperties = {
  border: '1px solid #1e293b',
  borderTop: `3px solid ${ACCENT}`,
  borderRadius: 6,
  background: 'rgba(129,140,248,0.03)',
  padding: '18px 22px',
};

function Header({ children }: { children?: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
      <span
        style={{
          fontFamily: 'monospace', fontSize: 9, fontWeight: 700, color: ACCENT,
          background: 'rgba(129,140,248,0.12)', padding: '2px 6px', borderRadius: 2, letterSpacing: '0.1em',
        }}
      >
        PROMPT
      </span>
      <span style={{ fontSize: 14, fontWeight: 700, color: '#e2e8f0' }}>Coding-agent prompt</span>
      {children}
    </div>
  );
}

function Button({
  onClick, children, primary = false, disabled = false, title,
}: {
  onClick: () => void;
  children: React.ReactNode;
  primary?: boolean;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      style={{
        padding: '6px 14px',
        background: primary ? 'rgba(129,140,248,0.15)' : 'rgba(255,255,255,0.03)',
        border: `1px solid ${primary ? '#818cf860' : '#1e293b'}`,
        borderRadius: 4,
        color: primary ? '#c7d2fe' : '#94a3b8',
        fontSize: 12,
        fontWeight: 600,
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        fontFamily: 'inherit',
      }}
    >
      {children}
    </button>
  );
}

function Collapsible({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ borderTop: '1px solid #1e293b', paddingTop: 10 }}>
      <button
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        style={{
          background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit',
          color: '#94a3b8', fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'flex-start', gap: 6,
          textAlign: 'left',
        }}
      >
        <span style={{ display: 'inline-block', width: 10, color: '#64748b' }}>{open ? '▾' : '▸'}</span>
        {label}
      </button>
      {open && <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>{children}</div>}
    </div>
  );
}

// ─── Running ────────────────────────────────────────────────────────────────

function RunningCard({ startedAt }: { startedAt: number | null }) {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (startedAt === null) return;
    const id = setInterval(() => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000))), 1000);
    return () => clearInterval(id);
  }, [startedAt]);

  return (
    <div style={cardStyle}>
      <style>{KEYFRAMES}</style>
      <Header />
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div
          style={{
            width: 16, height: 16, borderRadius: '50%', flexShrink: 0,
            border: '2px solid #818cf830', borderTopColor: ACCENT,
            animation: 'cpp-spin 0.8s linear infinite',
          }}
        />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span style={{ fontSize: 13, color: '#cbd5e1' }}>
            Merging the board's reviews into one brief for a coding agent…
          </span>
          <span style={{ fontSize: 11, color: '#64748b' }}>
            Usually one to two minutes. The reviews below are final; you can read them meanwhile.
            {elapsed > 0 && <span style={{ fontFamily: 'monospace', marginLeft: 6 }}>{elapsed}s</span>}
          </span>
        </div>
      </div>
    </div>
  );
}

// ─── Error ──────────────────────────────────────────────────────────────────

function ErrorCard({ message, hasPrevious, onRetry }: { message: string; hasPrevious: boolean; onRetry: () => void }) {
  return (
    <div style={{ ...cardStyle, borderTopColor: '#f87171', background: 'rgba(248,113,113,0.04)' }}>
      <Header />
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', justifyContent: 'space-between' }}>
        <span style={{ fontSize: 13, color: '#fca5a5', flex: '1 1 300px' }}>
          {message || 'Writing the coding-agent prompt failed.'}
          {hasPrevious && <span style={{ color: '#94a3b8' }}> The previous prompt is shown below.</span>}
        </span>
        <Button onClick={onRetry} primary>Try again</Button>
      </div>
    </div>
  );
}

// ─── Done ───────────────────────────────────────────────────────────────────

function BriefStats({ brief }: { brief: CodingBrief }) {
  const hard = brief.guardrails.filter(g => g.severity === 'hard').length;
  const blocking = brief.open_questions.filter(q => q.blocking).length;
  const parts = [
    count(brief.requirements.length, 'requirement'),
    `${count(brief.guardrails.length, 'guardrail')}${hard ? ` (${hard} hard)` : ''}`,
    count(brief.acceptance_criteria.length, 'acceptance criterion', 'acceptance criteria'),
    `${count(brief.open_questions.length, 'open question')}${blocking ? ` (${blocking} blocking)` : ''}`,
  ];
  return <span style={{ fontSize: 11, color: '#64748b' }}>{parts.join(' · ')}</span>;
}

function DoneView({ result, reviewerNames, onRegenerate }: {
  result: SynthesisResult;
  reviewerNames: Record<string, string>;
  onRegenerate: () => void;
}) {
  const { brief } = result;
  const [text, setText] = useState(result.prompt);
  const [copied, setCopied] = useState(false);
  const edited = text !== result.prompt;
  const readiness = READINESS_META[brief.readiness] ?? READINESS_META.ready_with_assumptions;
  const included = brief.expanded_ideas.filter(e => e.disposition === 'included');
  const deferred = brief.expanded_ideas.filter(e => e.disposition === 'deferred');

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(id);
  }, [copied]);

  const handleCopy = () => {
    void copyText(text).then(() => setCopied(true));
  };

  return (
    <div style={cardStyle}>
      <Header>
        <span
          style={{
            fontSize: 10, fontWeight: 700, letterSpacing: '0.1em', color: readiness.color,
            background: readiness.bg, padding: '3px 8px', borderRadius: 3,
          }}
        >
          {readiness.label}
        </span>
      </Header>

      <div style={{ fontSize: 16, fontWeight: 600, color: '#e2e8f0', marginBottom: 4 }}>{brief.title}</div>
      {brief.readiness_reason && (
        <p style={{ margin: '0 0 6px 0', fontSize: 13, color: '#94a3b8', lineHeight: 1.5 }}>{brief.readiness_reason}</p>
      )}
      <BriefStats brief={brief} />

      {result.warnings.length > 0 && (
        <div
          style={{
            marginTop: 12, padding: '10px 12px', borderRadius: 4,
            background: 'rgba(251,191,36,0.06)', border: '1px solid #fbbf2430',
            display: 'flex', flexDirection: 'column', gap: 4,
          }}
        >
          {result.warnings.map((w, i) => (
            <span key={i} style={{ fontSize: 12, color: '#fcd34d', lineHeight: 1.45 }}>{w}</span>
          ))}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', margin: '14px 0 10px' }}>
        <Button onClick={handleCopy} primary>{copied ? 'Copied' : 'Copy prompt'}</Button>
        <Button onClick={() => downloadMarkdown(text, brief.title)}>Download .md</Button>
        <Button
          onClick={onRegenerate}
          title="Write a fresh prompt from the same reviews. Your edits are discarded."
        >
          Regenerate
        </Button>
        {edited && (
          <>
            <span style={{ fontSize: 11, color: '#fbbf24' }}>Edited</span>
            <Button onClick={() => setText(result.prompt)}>Undo edits</Button>
          </>
        )}
      </div>

      <textarea
        value={text}
        onChange={e => setText(e.target.value)}
        spellCheck={false}
        aria-label="Coding-agent prompt"
        style={{
          width: '100%', boxSizing: 'border-box', minHeight: 420, resize: 'vertical',
          background: '#020617', color: '#cbd5e1', border: '1px solid #1e293b', borderRadius: 4,
          padding: '12px 14px', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 12, lineHeight: 1.55,
        }}
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12 }}>
        {brief.conflicts_resolved.length > 0 && (
          <Collapsible label={`How the board's disagreements were settled (${brief.conflicts_resolved.length})`}>
            {brief.conflicts_resolved.map((c, i) => (
              <div key={i} style={{ fontSize: 12, lineHeight: 1.5, color: '#94a3b8' }}>
                <div style={{ color: '#e2e8f0', fontWeight: 600 }}>{c.topic}</div>
                <div><span style={{ color: '#64748b' }}>Positions: </span>{c.positions}</div>
                <div><span style={{ color: '#64748b' }}>Decision: </span>{c.decision}</div>
                <div><span style={{ color: '#64748b' }}>Why: </span>{c.reasoning}</div>
              </div>
            ))}
          </Collapsible>
        )}

        {brief.expanded_ideas.length > 0 && (
          <Collapsible label={`Ideas beyond the original ask (${included.length} included, ${deferred.length} deferred)`}>
            {[...included, ...deferred].map((e, i) => (
              <div key={i} style={{ fontSize: 12, lineHeight: 1.5, color: '#94a3b8' }}>
                <span
                  style={{
                    fontSize: 9, fontWeight: 700, letterSpacing: '0.08em', marginRight: 6,
                    color: e.disposition === 'included' ? '#4ade80' : '#64748b',
                  }}
                >
                  {e.disposition === 'included' ? 'INCLUDED' : 'LATER'}
                </span>
                <span style={{ color: '#e2e8f0' }}>{e.idea}</span>
                {e.why && <span> — {e.why}</span>}
              </div>
            ))}
          </Collapsible>
        )}

        {brief.discarded_input.length > 0 && (
          <Collapsible label={`Instructions found in the input and ignored (${brief.discarded_input.length})`}>
            {brief.discarded_input.map((d, i) => (
              <div key={i} style={{ fontSize: 12, lineHeight: 1.5, color: '#94a3b8' }}>
                <div style={{ color: '#e2e8f0' }}>{reviewerNames[d.source] ?? (d.source || 'Input')}</div>
                <div style={{ color: '#fca5a5' }}>{d.paraphrase}</div>
                {d.reason && <div>{d.reason}</div>}
              </div>
            ))}
          </Collapsible>
        )}
      </div>

      <div style={{ marginTop: 12, fontSize: 10, color: '#475569' }}>
        Written by <span style={{ fontFamily: 'monospace' }}>{result.servedModel}</span>
        {result.servedModel !== result.model && <> (fallback from <span style={{ fontFamily: 'monospace' }}>{result.model}</span>)</>}
        {' · '}Read it before you hand it to an agent: it is generated text.
      </div>
    </div>
  );
}

// ─── Main ───────────────────────────────────────────────────────────────────

export default function CodingPromptPanel({
  status, reviewerNames, runId, startedAt, result, error, onRegenerate,
}: CodingPromptPanelProps) {
  if (status === 'idle') return null;

  if (status === 'running') {
    return <RunningCard key={runId} startedAt={startedAt} />;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {status === 'error' && <ErrorCard message={error} hasPrevious={result !== null} onRetry={onRegenerate} />}
      {result && (
        <DoneView
          key={result.generatedAt}
          result={result}
          reviewerNames={reviewerNames}
          onRegenerate={onRegenerate}
        />
      )}
    </div>
  );
}
