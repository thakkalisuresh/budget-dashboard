import React, { useState, useRef, useCallback, useMemo } from 'react';
import { X, Upload, FileText, AlertCircle, CheckCircle2, ShieldCheck, ChevronDown, ChevronUp, RefreshCw, Check, SkipForward, HelpCircle } from 'lucide-react';
import { parseStatementFile } from './csvParsers.js';
import { parseQIF  } from './qifParser.js';
import { parseOFX  } from './ofxParser.js';
import { parseMT940 } from './mt940Parser.js';
// PDF parsers are dynamically imported — only loaded when a PDF is actually dropped
const getPdfParsers = () => Promise.all([
  import('./pdfParsers.js'),
  import('./claudePdfParser.js'),
]);
import { runDeduplication, reconcileFingerprint, removeCredited } from './reconcileDedup.js';
import { getAllCategoryNames, fetchDetailRows, updateVendorAmounts, checkExistingExpense } from './sheetsApi.js';
import { monthForDate, saveMonthNote } from './monthList.js';
import { invalidateLedger } from './ledgerCache.js';
import { applyCardRules } from './smartRules.js';
import { addOrUpdateExpense } from './useExpense.js';

const BANK_LABELS = { chase: 'Chase', amex: 'American Express', generic: 'Generic' };
// Inline style objects — flip correctly in light and dark mode via OKLCH tokens
const BANK_STYLES = {
  chase:   { background: 'oklch(65% 0.16 220 / 12%)', color: 'oklch(50% 0.18 220)' },
  amex:    { background: 'oklch(65% 0.16 210 / 12%)', color: 'oklch(50% 0.18 210)' },
  generic: { background: 'var(--sur-8)',               color: 'var(--color-text-secondary)' },
};
const TYPE_STYLES = {
  purchase: { background: 'oklch(72% 0.17 145 / 12%)', color: 'oklch(44% 0.18 145)' },
  credit:   { background: 'oklch(78% 0.16 75 / 12%)',  color: 'oklch(50% 0.18 75)'  },
  transfer: { background: 'oklch(65% 0.20 285 / 12%)', color: 'oklch(52% 0.20 285)' },
};

function formatDate(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  } catch { return iso; }
}

// ── File row in upload list ───────────────────────────────────────────────────

function FileRow({ file, result, onRemove, onRetryWithPassword }) {
  const [expanded, setExpanded]     = useState(false);
  const [pwInput, setPwInput]       = useState('');
  const [pwRetrying, setPwRetrying] = useState(false);

  const needsPassword = result?.needsPassword;
  const counts = result && !needsPassword ? {
    purchase: result.transactions.filter(t => t.type === 'purchase').length,
    credit:   result.transactions.filter(t => t.type === 'credit').length,
    transfer: result.transactions.filter(t => t.type === 'transfer').length,
  } : null;

  const handlePasswordRetry = async () => {
    if (!pwInput.trim()) return;
    setPwRetrying(true);
    await onRetryWithPassword(file, pwInput.trim());
    setPwRetrying(false);
    setPwInput('');
  };

  return (
    <div className="rounded-2xl overflow-hidden" style={{ background: 'var(--sur-5)', border: '1px solid var(--sur-8)' }}>
      <div className="flex items-center gap-3 px-4 py-3">
        <FileText className="w-4 h-4 flex-shrink-0" style={{ color: 'var(--color-text-muted)' }} />
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold truncate" style={{ color: 'var(--color-text)' }}>{file.name}</p>
          {result && !result.error && !needsPassword && (
            <div className="flex items-center gap-2 mt-1 flex-wrap">
              <span className="text-[10px] font-black px-2 py-0.5 rounded-full" style={BANK_STYLES[result.bank] || BANK_STYLES.generic}>
                {BANK_LABELS[result.bank] || 'Generic'}
              </span>
              <span className="text-[10px]" style={{ color: 'var(--color-text-muted)' }}>{result.transactions.length} transactions</span>
              {counts.credit > 0   && <span className="text-[10px]" style={{ color: 'var(--color-warning)' }}>{counts.credit} credit{counts.credit > 1 ? 's' : ''}</span>}
              {counts.transfer > 0 && <span className="text-[10px]" style={{ color: 'oklch(52% 0.20 285)' }}>{counts.transfer} transfer{counts.transfer > 1 ? 's' : ''}</span>}
              {result.via === 'claude' && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full" style={{ background: 'oklch(65% 0.20 285 / 12%)', color: 'oklch(52% 0.20 285)' }}>✦ Claude AI</span>}
              {result.via === 'pdfjs'  && <span className="text-[10px]" style={{ color: 'var(--color-text-muted)' }}>PDF</span>}
            </div>
          )}
          {result?.error && (
            <p className="text-xs text-rose-500 mt-0.5 flex items-center gap-1">
              <AlertCircle className="w-3 h-3" /> {result.error}
            </p>
          )}
          {needsPassword && (
            <p className="text-xs mt-0.5 font-medium" style={{ color: 'var(--color-warning)' }}>
              {result.wrongPassword ? 'Wrong password — try again' : 'Password protected'}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          {result && !result.error && !needsPassword && (
            <button onClick={() => setExpanded(v => !v)}
              className="p-1.5 rounded-xl transition-colors" style={{ color: 'var(--color-text-muted)' }}>
              {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          )}
          <button onClick={onRemove}
            className="p-1.5 rounded-xl transition-colors" style={{ color: 'var(--color-text-muted)' }}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Password input — shown when PDF needs a password */}
      {needsPassword && (
        <div className="px-4 pb-3 pt-2 flex gap-2" style={{ borderTop: '1px solid var(--sur-8)' }}>
          <input
            type="password"
            placeholder="Enter PDF password…"
            value={pwInput}
            onChange={e => setPwInput(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && handlePasswordRetry()}
            autoFocus
            className="flex-1 rounded-xl px-3 py-1.5 text-xs outline-none"
            style={{ background: 'var(--sur-5)', border: '1px solid var(--sur-12)', color: 'var(--color-text)' }}
          />
          <button
            onClick={handlePasswordRetry}
            disabled={!pwInput.trim() || pwRetrying}
            className="px-3 py-1.5 rounded-xl text-xs font-bold text-white transition-colors disabled:opacity-40"
            style={{ background: 'var(--color-accent)' }}
          >
            {pwRetrying ? '…' : 'Unlock'}
          </button>
        </div>
      )}


      {/* Expanded transaction preview */}
      {expanded && result && !result.error && (
        <div className="max-h-48 overflow-y-auto" style={{ borderTop: '1px solid var(--sur-8)' }}>
          <table className="w-full text-xs">
            <thead>
              <tr style={{ borderBottom: '1px solid var(--sur-8)', background: 'var(--sur-3)' }}>
                <th className="text-left px-4 py-2 font-black uppercase tracking-wider" style={{ color: 'var(--color-text-muted)' }}>Date</th>
                <th className="text-left px-4 py-2 font-black uppercase tracking-wider" style={{ color: 'var(--color-text-muted)' }}>Vendor</th>
                <th className="text-right px-4 py-2 font-black uppercase tracking-wider" style={{ color: 'var(--color-text-muted)' }}>Amount</th>
                <th className="text-left px-4 py-2 font-black uppercase tracking-wider" style={{ color: 'var(--color-text-muted)' }}>Type</th>
              </tr>
            </thead>
            <tbody>
              {result.transactions.map((t, idx) => (
                <tr key={t.id} style={idx > 0 ? { borderTop: '1px solid var(--sur-6)' } : {}}>
                  <td className="px-4 py-2 whitespace-nowrap" style={{ color: 'var(--color-text-muted)' }}>{formatDate(t.date)}</td>
                  <td className="px-4 py-2 max-w-[160px] truncate" style={{ color: 'var(--color-text)' }} title={t.rawVendor}>{t.vendor}</td>
                  <td className="px-4 py-2 text-right font-bold tabular-nums" style={{ color: 'var(--color-text)' }}>${t.amount.toFixed(2)}</td>
                  <td className="px-4 py-2">
                    <span className={`text-[10px] font-black px-2 py-0.5 rounded-full capitalize ${TYPE_COLORS[t.type] || ''}`}>
                      {t.type}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── Main dialog ───────────────────────────────────────────────────────────────

// ── Status config ─────────────────────────────────────────────────────────────

// ── Review sub-components ─────────────────────────────────────────────────────

function ReviewSection({ title, count, dot, children, defaultOpen = true, actionLabel, onSelectAll, onSkipAll }) {
  const [open, setOpen] = useState(defaultOpen);
  if (count === 0) return null;
  return (
    <div className="rounded-2xl overflow-hidden" style={{ border: '1px solid var(--sur-8)' }}>
      <button
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center justify-between px-4 py-3 transition-colors"
        style={{ background: 'var(--sur-5)' }}
      >
        <div className="flex items-center gap-2.5">
          <div className={`w-2 h-2 rounded-full flex-shrink-0 ${dot}`} />
          <span className="text-sm font-black" style={{ color: 'var(--color-text)' }}>{title}</span>
          <span
            className="text-xs font-bold px-2 py-0.5 rounded-full"
            style={{ color: 'var(--color-text-muted)', background: 'var(--sur-8)', border: '1px solid var(--sur-10)' }}
          >{count}</span>
        </div>
        <div className="flex items-center gap-2">
          {open && onSelectAll && (
            <button onClick={e => { e.stopPropagation(); onSelectAll(); }}
              className="text-[10px] font-black hover:underline px-1" style={{ color: 'var(--color-success)' }}>
              All in
            </button>
          )}
          {open && onSkipAll && (
            <button onClick={e => { e.stopPropagation(); onSkipAll(); }}
              className="text-[10px] font-black hover:underline px-1" style={{ color: 'var(--color-text-muted)' }}>
              Skip all
            </button>
          )}
          {open
            ? <ChevronUp className="w-3.5 h-3.5" style={{ color: 'var(--color-text-muted)' }} />
            : <ChevronDown className="w-3.5 h-3.5" style={{ color: 'var(--color-text-muted)' }} />}
        </div>
      </button>
      {open && <div>{children}</div>}
    </div>
  );
}

function CategorySelect({ value, onChange, categories }) {
  return (
    <select
      value={value}
      onChange={e => onChange(e.target.value)}
      className="rounded-xl px-2 py-1.5 text-xs font-bold outline-none cursor-pointer max-w-[130px]"
      style={{ background: 'var(--sur-8)', border: '1px solid var(--sur-12)', color: 'var(--color-text)' }}
    >
      {categories.map(c => <option key={c} value={c}>{c}</option>)}
    </select>
  );
}

function ActionToggle({ action, options, onChange }) {
  return (
    <div className="flex rounded-xl overflow-hidden flex-shrink-0" style={{ border: '1px solid var(--sur-12)' }}>
      {options.map(opt => (
        <button
          key={opt.value}
          onClick={() => onChange(opt.value)}
          className={`px-2.5 py-1.5 text-[10px] font-black transition-colors ${action === opt.value && opt.activeClass ? opt.activeClass : ''}`}
          style={action !== opt.value
            ? { background: 'var(--sur-5)', color: 'var(--color-text-muted)' }
            : (opt.activeStyle || {})}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

// New transaction row
function NewRow({ tx, decision, onChange, categories }) {
  return (
    <div className={`px-4 py-3 flex flex-col gap-2 transition-opacity ${decision?.action === 'skip' ? 'opacity-40' : ''}`}>
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0 space-y-2">
          <input
            type="text"
            value={decision?.vendor ?? tx.vendor}
            onChange={e => onChange({ vendor: e.target.value })}
            disabled={decision?.action === 'skip'}
            className="w-full rounded-xl px-3 py-1.5 text-sm font-bold outline-none disabled:opacity-50"
            style={{ background: 'var(--sur-5)', border: '1px solid var(--sur-12)', color: 'var(--color-text)' }}
          />
          <div className="flex items-center gap-2 flex-wrap">
            <CategorySelect value={decision?.category ?? tx.suggestedCategory ?? 'Misc'} onChange={v => onChange({ category: v })} categories={categories} />
            <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{formatDate(tx.date)}</span>
          </div>
        </div>
        <div className="flex flex-col items-end gap-2 flex-shrink-0">
          <span className="text-sm font-black tabular-nums" style={{ color: 'var(--color-text)' }}>${tx.amount.toFixed(2)}</span>
          <ActionToggle
            action={decision?.action ?? 'import'}
            onChange={v => onChange({ action: v })}
            options={[
              { value: 'import', label: '✓ Import', activeClass: 'bg-emerald-500 text-white' },
              { value: 'skip',   label: 'Skip',     activeStyle: { background: 'var(--sur-10)', color: 'var(--color-text-secondary)' } },
            ]}
          />
        </div>
      </div>
    </div>
  );
}

// Credit row
function CreditRow({ tx, decision, onChange }) {
  return (
    <div className="px-4 py-3 flex items-center gap-3">
      <div className="flex-1 min-w-0">
        <p className="text-sm font-bold truncate" style={{ color: 'var(--color-text)' }}>{tx.vendor}</p>
        <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>
          {tx.matchedVendor
            ? <>Matches <span className="font-bold" style={{ color: 'var(--color-text-secondary)' }}>{tx.matchedVendor}</span> in {tx.matchedCategory}</>
            : 'No matching expense found'}
          {' · '}{formatDate(tx.date)}
        </p>
      </div>
      <div className="flex flex-col items-end gap-2 flex-shrink-0">
        <span className="text-sm font-black tabular-nums" style={{ color: 'var(--color-warning)' }}>+${tx.amount.toFixed(2)}</span>
        <ActionToggle
          action={decision?.action ?? 'ignore'}
          onChange={v => onChange({ action: v })}
          options={[
            { value: 'apply',  label: 'Apply',  activeClass: 'bg-amber-500 text-white', disabled: !tx.matchedVendor },
            { value: 'ignore', label: 'Ignore', activeStyle: { background: 'var(--sur-10)', color: 'var(--color-text-secondary)' } },
          ].filter(o => !o.disabled || o.value !== 'apply' || tx.matchedVendor)}
        />
      </div>
    </div>
  );
}

// Transfer row
function TransferRow({ tx, decision, onChange, categories }) {
  return (
    <div className="px-4 py-3 flex items-center gap-3">
      <div className="flex-1 min-w-0">
        <p className="text-sm font-bold truncate" style={{ color: 'var(--color-text)' }}>{tx.vendor}</p>
        <div className="flex items-center gap-2 mt-1 flex-wrap">
          {decision?.action === 'import' && (
            <CategorySelect value={decision?.category ?? 'Misc'} onChange={v => onChange({ category: v })} categories={categories} />
          )}
          <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{formatDate(tx.date)}</span>
        </div>
      </div>
      <div className="flex flex-col items-end gap-2 flex-shrink-0">
        <span className="text-sm font-black tabular-nums" style={{ color: 'var(--color-text)' }}>${tx.amount.toFixed(2)}</span>
        <ActionToggle
          action={decision?.action ?? 'skip'}
          onChange={v => onChange({ action: v })}
          options={[
            { value: 'import', label: 'As expense', activeClass: 'bg-violet-500 text-white' },
            { value: 'skip',   label: 'Skip',        activeStyle: { background: 'var(--sur-10)', color: 'var(--color-text-secondary)' } },
          ]}
        />
      </div>
    </div>
  );
}

// Cross-month row
function CrossMonthRow({ tx, note, decision, onChange, categories }) {
  return (
    <div className="px-4 py-3 flex items-center gap-3">
      <div className="flex-1 min-w-0">
        <p className="text-sm font-bold truncate" style={{ color: 'var(--color-text)' }}>{tx.vendor}</p>
        <div className="flex items-center gap-2 mt-1 flex-wrap">
          {decision?.action === 'import' && (
            <CategorySelect value={decision?.category ?? tx.suggestedCategory ?? 'Misc'} onChange={v => onChange({ category: v })} categories={categories} />
          )}
          <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{formatDate(tx.date)}</span>
          {decision?.action === 'import' && note && <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{note}</span>}
        </div>
      </div>
      <div className="flex flex-col items-end gap-2 flex-shrink-0">
        <span className="text-sm font-black tabular-nums" style={{ color: 'var(--color-text)' }}>${tx.amount.toFixed(2)}</span>
        <ActionToggle
          action={decision?.action ?? 'skip'}
          onChange={v => onChange({ action: v })}
          options={[
            { value: 'import', label: 'Import', activeClass: 'bg-blue-500 text-white' },
            { value: 'skip',   label: 'Skip',   activeStyle: { background: 'var(--sur-10)', color: 'var(--color-text-secondary)' } },
          ]}
        />
      </div>
    </div>
  );
}

// ── CSV export help accordion ─────────────────────────────────────────────────

const CSV_BANKS = [
  {
    id: 'chase',
    name: 'Chase',
    activeStyle: { background: 'oklch(65% 0.16 220 / 12%)', border: '1px solid oklch(65% 0.16 220 / 25%)', color: 'oklch(50% 0.18 220)' },
    numStyle:    { background: 'oklch(65% 0.16 220 / 12%)', color: 'oklch(50% 0.18 220)' },
    steps: [
      'Sign in at chase.com and select your account',
      'Click the "Download account activity" icon near the top of the transactions list',
      'Set your desired date range',
      'For file type, select "Spreadsheet (Excel, CSV)"',
      'Click Download',
    ],
  },
  {
    id: 'amex',
    name: 'Amex',
    activeStyle: { background: 'oklch(65% 0.16 210 / 12%)', border: '1px solid oklch(65% 0.16 210 / 25%)', color: 'oklch(50% 0.18 210)' },
    numStyle:    { background: 'oklch(65% 0.16 210 / 12%)', color: 'oklch(50% 0.18 210)' },
    steps: [
      'Sign in at americanexpress.com and select your card',
      'Click the "Statements & Activity" tab',
      'Click "Download Transactions"',
      'Choose your date range (up to 2 years back)',
      'Select CSV as the file format',
      'Click Download',
    ],
  },
];

function CsvHelpAccordion() {
  const [open, setOpen]         = useState(false);
  const [activeBank, setActiveBank] = useState('chase');
  const bank = CSV_BANKS.find(b => b.id === activeBank);

  return (
    <div className="rounded-2xl overflow-hidden" style={{ border: '1px solid var(--sur-8)' }}>
      <button
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center justify-between px-4 py-3 transition-colors"
        style={{ background: 'var(--sur-5)' }}
      >
        <div className="flex items-center gap-2" style={{ color: 'var(--color-text-secondary)' }}>
          <HelpCircle className="w-4 h-4" style={{ color: 'var(--color-text-muted)' }} />
          <span className="text-xs font-bold">How to export your CSV from your bank</span>
        </div>
        {open
          ? <ChevronUp className="w-3.5 h-3.5" style={{ color: 'var(--color-text-muted)' }} />
          : <ChevronDown className="w-3.5 h-3.5" style={{ color: 'var(--color-text-muted)' }} />}
      </button>

      {open && (
        <div className="px-4 pb-4 pt-3 space-y-3">
          {/* Bank tabs */}
          <div className="flex gap-2">
            {CSV_BANKS.map(b => (
              <button
                key={b.id}
                onClick={() => setActiveBank(b.id)}
                className="px-3 py-1.5 rounded-xl text-xs font-black transition-all"
                style={activeBank === b.id ? b.activeStyle : {
                  background: 'var(--sur-5)',
                  border: '1px solid var(--sur-10)',
                  color: 'var(--color-text-muted)',
                }}
              >
                {b.name}
              </button>
            ))}
          </div>

          {/* Steps */}
          <ol className="space-y-2">
            {bank.steps.map((step, i) => (
              <li key={i} className="flex items-start gap-3 text-xs">
                <span
                  className="w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 text-[10px] font-black mt-0.5"
                  style={bank.numStyle}
                >
                  {i + 1}
                </span>
                <span className="leading-relaxed" style={{ color: 'var(--color-text-secondary)' }}>{step}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

const STATUS_CONFIG = {
  new:            { label: 'New',           style: { background: 'oklch(72% 0.17 145 / 12%)', color: 'oklch(44% 0.18 145)' },  dot: 'bg-emerald-500' },
  already_logged: { label: 'Already logged', style: { background: 'var(--sur-8)',               color: 'var(--color-text-muted)' }, dot: 'bg-slate-400' },
  credit:         { label: 'Credit',         style: { background: 'oklch(78% 0.16 75 / 12%)',  color: 'oklch(50% 0.18 75)' },   dot: 'bg-amber-500' },
  transfer:       { label: 'Transfer',       style: { background: 'oklch(65% 0.20 285 / 12%)', color: 'oklch(52% 0.20 285)' },  dot: 'bg-violet-500' },
  cross_month:    { label: 'Other month',    style: { background: 'oklch(65% 0.16 220 / 12%)', color: 'oklch(50% 0.18 220)' },  dot: 'bg-blue-500' },
};

function initDecisions(annotated) {
  const d = {};
  for (const tx of annotated) {
    // Net-zero pairs default to skip regardless of underlying status
    if (tx.netZeroPair) {
      if (tx.status === 'new')
        d[tx.id] = { action: 'skip', vendor: tx.vendor, category: tx.suggestedCategory || 'Misc' };
      else
        d[tx.id] = { action: 'ignore' };
      continue;
    }
    if (tx.status === 'new')
      d[tx.id] = { action: 'import', vendor: tx.vendor, category: tx.suggestedCategory || 'Misc' };
    else if (tx.status === 'credit')
      d[tx.id] = { action: tx.matchedVendor ? 'apply' : 'ignore' };
    else if (tx.status === 'transfer')
      d[tx.id] = { action: 'skip', category: 'Misc' };
    else if (tx.status === 'cross_month')
      d[tx.id] = { action: 'skip', category: tx.suggestedCategory || 'Misc' };
  }
  return d;
}

export function ReconcileDialog({ monthName, sheetId, months = [], accessToken, onClose, onComplete, smartRules = [], cardRules = [], reconciledFingerprints = [], onAddFingerprints, onInvestContribution }) {
  const [step, setStep]             = useState('upload'); // 'upload'|'deduping'|'deduped'|'review'|'importing'|'done'
  const [files, setFiles]           = useState([]);
  const [dragging, setDragging]     = useState(false);
  const [parsing, setParsing]       = useState(false);
  const [annotated, setAnnotated]   = useState([]);
  const [dedupError, setDedupError] = useState('');
  const [decisions, setDecisions]   = useState({});
  const [importProgress, setImportProgress] = useState({ current: 0, total: 0 });
  const [importSummary, setImportSummary]   = useState(null); // { imported, creditsApplied, skipped, failed }
  const fileInputRef                = useRef(null);

  const categories = useMemo(() => getAllCategoryNames(), []);

  const allTransactions = files.flatMap(f => f.result?.transactions || []);
  const hasAnyError     = files.some(f => f.result?.error);
  const hasFiles        = files.length > 0;
  const hasResults      = files.some(f => f.result && !f.result.error && !f.result.needsPassword);

  const parseSingleFile = useCallback(async (file, password) => {
    const name = file.name.toLowerCase();
    let result;

    if (name.endsWith('.pdf')) {
      const [{ parsePdfStatement }, { parsePdfWithClaude }] = await getPdfParsers();
      const pdfResult = await parsePdfStatement(file, password);
      if (pdfResult.needsPassword) return pdfResult;
      if (pdfResult.transactions.length > 0) {
        result = { ...pdfResult, via: 'pdfjs' };
      } else {
        result = await parsePdfWithClaude(file, pdfResult.lines || [], accessToken);
        if (!result.error) result.via = 'claude';
      }
    } else if (name.endsWith('.qif')) {
      result = parseQIF(await file.text(), file.name);
    } else if (name.endsWith('.ofx') || name.endsWith('.qfx')) {
      result = parseOFX(await file.text(), file.name);
    } else if (name.endsWith('.mt940') || name.endsWith('.sta') || name.endsWith('.mta')) {
      result = parseMT940(await file.text(), file.name);
    } else {
      result = parseStatementFile(await file.text(), file.name);
    }

    return result;
  }, [accessToken]);

  const processFiles = useCallback(async (newFiles) => {
    setParsing(true);
    const parsed = await Promise.all(
      Array.from(newFiles).map(async file => ({ file, result: await parseSingleFile(file) }))
    );
    setFiles(prev => {
      const existing = new Set(prev.map(f => f.file.name));
      const fresh = parsed.filter(p => !existing.has(p.file.name));
      return [...prev, ...fresh];
    });
    setParsing(false);
  }, [parseSingleFile]);

  const handleRetryWithPassword = useCallback(async (file, password) => {
    const result = await parseSingleFile(file, password);
    setFiles(prev => prev.map(f => f.file.name === file.name ? { ...f, result } : f));
  }, [parseSingleFile]);

  const handleFileInput = (e) => {
    if (e.target.files?.length) processFiles(e.target.files);
    e.target.value = '';
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setDragging(false);
    const SUPPORTED_EXTS = ['.csv', '.pdf', '.qif', '.ofx', '.qfx', '.mt940', '.sta', '.mta'];
    const supported = Array.from(e.dataTransfer.files).filter(f =>
      SUPPORTED_EXTS.some(ext => f.name.toLowerCase().endsWith(ext)) ||
      f.type === 'text/csv' || f.type === 'application/pdf'
    );
    if (supported.length) processFiles(supported);
  };

  const removeFile = (fileName) =>
    setFiles(prev => prev.filter(f => f.file.name !== fileName));

  const handleContinue = async () => {
    setStep('deduping');
    setDedupError('');
    try {
      const result = await runDeduplication(allTransactions, sheetId, accessToken, monthName, smartRules, reconciledFingerprints);
      setAnnotated(result);
      setStep('deduped');
    } catch (e) {
      setDedupError(e.message || 'Failed to check existing transactions.');
      setStep('upload');
    }
  };

  const handleReview = () => {
    setDecisions(initDecisions(annotated));
    setStep('review');
  };

  const updateDecision = (id, patch) =>
    setDecisions(prev => ({ ...prev, [id]: { ...prev[id], ...patch } }));

  const setAllInGroup = (ids, action) =>
    setDecisions(prev => {
      const next = { ...prev };
      ids.forEach(id => { next[id] = { ...next[id], action }; });
      return next;
    });

  const handleConfirmImport = async () => {
    const actionable = annotated.filter(tx => {
      const d = decisions[tx.id];
      return d?.action === 'import' || d?.action === 'apply';
    });
    setImportProgress({ current: 0, total: actionable.length });
    setStep('importing');

    let imported = 0, creditsApplied = 0, skipped = 0, failed = 0;
    const done = []; // only these are remembered, so a failed import can be retried

    for (const tx of annotated) {
      const d = decisions[tx.id];
      if (!d || (d.action !== 'import' && d.action !== 'apply')) {
        skipped++;
        continue;
      }
      try {
        if (d.action === 'import') {
          const category = d.category || tx.suggestedCategory || 'Misc';
          const vendor   = (d.vendor || tx.vendor).trim();
          const card     = applyCardRules(vendor, category, cardRules) || '';
          // A line dated in another month goes to that month's sheet, if there is one
          const target   = monthForDate(months, tx.date, { sheetId, name: monthName });
          if (target.sheetId !== sheetId) {
            // Deduplication only looked at this month's sheet
            if (await checkExistingExpense(category, vendor, tx.amount, accessToken, target.sheetId)) {
              done.push(tx);
              skipped++;
              setImportProgress(prev => ({ ...prev, current: prev.current + 1 }));
              continue;
            }
            invalidateLedger(target.sheetId);
          }
          await addOrUpdateExpense(category, vendor, tx.amount, accessToken, target.sheetId, target.name, 'import', tx.date, card);
          // Mirror Investment-category imports into the Invest tab (fire-and-forget)
          if (category === 'Investment') onInvestContribution?.({ vendor, amount: tx.amount, txDate: tx.date || null });
          imported++;
          done.push(tx);
        } else if (d.action === 'apply' && tx.matchedCategory && tx.matchedVendor) {
          const rows  = await fetchDetailRows(tx.matchedCategory, accessToken, sheetId, monthName);
          const match = removeCredited(rows, tx.matchedVendor, tx.amount);
          if (match) {
            const { row, amounts, uuids } = match;
            const prevTotal = row.amounts.reduce((a, b) => a + b, 0);
            await updateVendorAmounts(tx.matchedCategory, row.rowIndex, amounts, accessToken, sheetId, row.description, prevTotal, uuids, row._v2, row);
            creditsApplied++;
            done.push(tx);
          } else {
            skipped++;
          }
        }
      } catch (e) {
        console.warn('Import failed for', tx.vendor, e);
        failed++;
      }
      setImportProgress(prev => ({ ...prev, current: prev.current + 1 }));
    }

    // Persist fingerprints for all successfully imported transactions
    const newFingerprints = done.map(reconcileFingerprint).filter(Boolean);
    if (newFingerprints.length > 0) onAddFingerprints?.(newFingerprints);

    setImportSummary({ imported, creditsApplied, skipped, failed });
    setStep('done');
  };

  // Upload step summary counts
  const uploadCounts = {
    purchase: allTransactions.filter(t => t.type === 'purchase').length,
    credit:   allTransactions.filter(t => t.type === 'credit').length,
    transfer: allTransactions.filter(t => t.type === 'transfer').length,
  };

  // Dedup step summary counts
  const dedupCounts = Object.fromEntries(
    Object.keys(STATUS_CONFIG).map(s => [s, annotated.filter(t => t.status === s).length])
  );

  // Review step groups
  const netZeroPairs  = annotated.filter(t => t.netZeroPair);
  const newTxs        = annotated.filter(t => t.status === 'new'          && !t.netZeroPair);
  const creditTxs     = annotated.filter(t => t.status === 'credit'       && !t.netZeroPair);
  const transferTxs   = annotated.filter(t => t.status === 'transfer'     && !t.netZeroPair);
  const crossTxs      = annotated.filter(t => t.status === 'cross_month'  && !t.netZeroPair);
  const loggedTxs     = annotated.filter(t => t.status === 'already_logged');

  const importCount = Object.values(decisions).filter(d =>
    d.action === 'import' || d.action === 'apply'
  ).length;

  return (
    <>
      <div
        className="fixed inset-0 z-40 animate-overlay-in"
        style={{ background: 'oklch(0% 0 0 / 50%)', backdropFilter: 'blur(4px)' }}
        onClick={onClose}
      />
      <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
        <div
          className="glass-heavy animate-sheet-up rounded-t-3xl sm:rounded-3xl w-full sm:max-w-lg overflow-hidden max-h-[90vh] flex flex-col"
          style={{ border: '1px solid var(--sur-10)', borderBottom: 'none' }}
        >
          <div className="w-10 h-1 rounded-full mx-auto mt-3 mb-1 sm:hidden flex-shrink-0" style={{ background: 'var(--sur-20)' }} />

          {/* Header */}
          <div className="flex items-center justify-between px-6 pt-6 pb-5 flex-shrink-0" style={{ borderBottom: '1px solid var(--sur-8)' }}>
            <div>
              <p className="text-base font-black" style={{ color: 'var(--color-text)' }}>Reconcile {monthName}</p>
              <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>Upload bank statements to match against your logged expenses</p>
            </div>
            <button onClick={onClose} className="p-2 rounded-xl transition-colors" style={{ color: 'var(--color-text-muted)' }}>
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4">

            {/* ── Step: deduping ── */}
            {step === 'deduping' && (
              <div className="flex flex-col items-center justify-center py-16 gap-5">
                <RefreshCw className="w-10 h-10 animate-spin" style={{ color: 'var(--color-accent-text)' }} />
                <div className="text-center">
                  <p className="text-base font-black" style={{ color: 'var(--color-text)' }}>Checking your logged expenses…</p>
                  <p className="text-xs mt-1" style={{ color: 'var(--color-text-muted)' }}>Comparing {allTransactions.length} bank transactions against your sheets</p>
                </div>
              </div>
            )}

            {/* ── Step: deduped summary ── */}
            {step === 'deduped' && (
              <div className="space-y-3">
                <p className="text-xs font-black uppercase tracking-widest" style={{ color: 'var(--color-text-muted)' }}>Results</p>
                {Object.entries(STATUS_CONFIG).map(([status, cfg]) => {
                  const count = dedupCounts[status] || 0;
                  if (count === 0) return null;
                  return (
                    <div key={status} className="flex items-center justify-between rounded-2xl px-4 py-3.5" style={{ background: 'var(--sur-5)', border: '1px solid var(--sur-8)' }}>
                      <div className="flex items-center gap-3">
                        <div className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${cfg.dot}`} />
                        <span className="text-sm font-bold" style={{ color: 'var(--color-text)' }}>{cfg.label}</span>
                      </div>
                      <span className={`text-xs font-black px-2.5 py-1 rounded-full ${cfg.color}`}>{count}</span>
                    </div>
                  );
                })}
                {dedupCounts.already_logged > 0 && (
                  <p className="text-xs px-1" style={{ color: 'var(--color-text-muted)' }}>
                    {dedupCounts.already_logged} transaction{dedupCounts.already_logged !== 1 ? 's' : ''} already in your sheets — will be skipped automatically.
                  </p>
                )}
              </div>
            )}

            {/* ── Step: importing ── */}
            {step === 'importing' && (
              <div className="flex flex-col items-center justify-center py-16 gap-5">
                <RefreshCw className="w-10 h-10 animate-spin" style={{ color: 'var(--color-accent-text)' }} />
                <div className="text-center">
                  <p className="text-base font-black" style={{ color: 'var(--color-text)' }}>Importing…</p>
                  <p className="text-xs mt-1" style={{ color: 'var(--color-text-muted)' }}>{importProgress.current} of {importProgress.total} done</p>
                </div>
                {/* Progress bar */}
                <div className="w-48 h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--sur-10)' }}>
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: importProgress.total > 0 ? `${(importProgress.current / importProgress.total) * 100}%` : '0%',
                      background: 'var(--color-accent)',
                    }}
                  />
                </div>
              </div>
            )}

            {/* ── Step: done ── */}
            {step === 'done' && importSummary && (
              <div className="flex flex-col items-center py-10 gap-6">
                <div className="w-16 h-16 rounded-2xl flex items-center justify-center" style={{ background: 'oklch(72% 0.17 145 / 15%)' }}>
                  <CheckCircle2 className="w-8 h-8" style={{ color: 'var(--color-success)' }} />
                </div>
                <div className="text-center">
                  <p className="text-lg font-black" style={{ color: 'var(--color-text)' }}>Reconciliation complete</p>
                  <p className="text-sm mt-1" style={{ color: 'var(--color-text-muted)' }}>{monthName}</p>
                </div>
                <div className="w-full space-y-2">
                  {importSummary.imported > 0 && (
                    <div className="flex items-center justify-between rounded-2xl px-4 py-3" style={{ background: 'oklch(72% 0.17 145 / 10%)', border: '1px solid oklch(72% 0.17 145 / 20%)' }}>
                      <span className="text-sm font-bold" style={{ color: 'var(--color-success)' }}>Transactions imported</span>
                      <span className="text-sm font-black" style={{ color: 'var(--color-success)' }}>{importSummary.imported}</span>
                    </div>
                  )}
                  {importSummary.creditsApplied > 0 && (
                    <div className="flex items-center justify-between rounded-2xl px-4 py-3" style={{ background: 'oklch(78% 0.16 75 / 10%)', border: '1px solid oklch(78% 0.16 75 / 20%)' }}>
                      <span className="text-sm font-bold" style={{ color: 'var(--color-warning)' }}>Credits applied</span>
                      <span className="text-sm font-black" style={{ color: 'var(--color-warning)' }}>{importSummary.creditsApplied}</span>
                    </div>
                  )}
                  {importSummary.skipped > 0 && (
                    <div className="flex items-center justify-between rounded-2xl px-4 py-3" style={{ background: 'var(--sur-8)' }}>
                      <span className="text-sm font-bold" style={{ color: 'var(--color-text-muted)' }}>Skipped</span>
                      <span className="text-sm font-black" style={{ color: 'var(--color-text-muted)' }}>{importSummary.skipped}</span>
                    </div>
                  )}
                  {importSummary.failed > 0 && (
                    <div className="flex items-center justify-between rounded-2xl px-4 py-3" style={{ background: 'oklch(62% 0.22 25 / 10%)', border: '1px solid oklch(62% 0.22 25 / 20%)' }}>
                      <span className="text-sm font-bold" style={{ color: 'var(--color-danger)' }}>Failed (check console)</span>
                      <span className="text-sm font-black" style={{ color: 'var(--color-danger)' }}>{importSummary.failed}</span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* ── Step: review ── */}
            {step === 'review' && (
              <div className="space-y-3">
                {/* Summary pill */}
                <div className="flex items-center justify-between rounded-2xl px-4 py-2.5" style={{ background: 'var(--color-accent-subtle)', border: '1px solid var(--color-accent-border)' }}>
                  <span className="text-xs font-bold" style={{ color: 'var(--color-accent-text)' }}>
                    {importCount} transaction{importCount !== 1 ? 's' : ''} will be imported
                  </span>
                  {loggedTxs.length > 0 && (
                    <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{loggedTxs.length} already logged — skipped</span>
                  )}
                </div>

                {/* Net-zero pairs */}
                {netZeroPairs.length > 0 && (
                  <ReviewSection title="Net-zero pairs" count={netZeroPairs.length} dot="bg-slate-400" defaultOpen
                    onSelectAll={() => {
                      setDecisions(prev => {
                        const next = { ...prev };
                        netZeroPairs.forEach(tx => {
                          next[tx.id] = tx.status === 'new'
                            ? { ...next[tx.id], action: 'import' }
                            : { ...next[tx.id], action: tx.matchedVendor ? 'apply' : 'ignore' };
                        });
                        return next;
                      });
                    }}
                    onSkipAll={() => {
                      setDecisions(prev => {
                        const next = { ...prev };
                        netZeroPairs.forEach(tx => {
                          next[tx.id] = tx.status === 'new'
                            ? { ...next[tx.id], action: 'skip' }
                            : { ...next[tx.id], action: 'ignore' };
                        });
                        return next;
                      });
                    }}
                  >
                    <div className="px-4 py-2.5" style={{ background: 'var(--sur-5)' }}>
                      <p className="text-xs leading-relaxed" style={{ color: 'var(--color-text-muted)' }}>
                        These purchase/refund pairs net to <span className="font-black" style={{ color: 'var(--color-text)' }}>$0</span> with no match in your dashboard. Defaulted to skip — import both if this was a real exchange.
                      </p>
                    </div>
                    {netZeroPairs.filter(t => t.status === 'new').map(tx => (
                      <NewRow key={tx.id} tx={tx} decision={decisions[tx.id]}
                        onChange={p => updateDecision(tx.id, p)} categories={categories} />
                    ))}
                    {netZeroPairs.filter(t => t.status === 'credit').map(tx => (
                      <CreditRow key={tx.id} tx={tx} decision={decisions[tx.id]}
                        onChange={p => updateDecision(tx.id, p)} />
                    ))}
                  </ReviewSection>
                )}

                {/* New transactions */}
                <ReviewSection
                  title="New transactions" count={newTxs.length} dot="bg-emerald-500" defaultOpen
                  onSelectAll={() => setAllInGroup(newTxs.map(t => t.id), 'import')}
                  onSkipAll={()   => setAllInGroup(newTxs.map(t => t.id), 'skip')}
                >
                  {newTxs.map(tx => (
                    <NewRow key={tx.id} tx={tx} decision={decisions[tx.id]}
                      onChange={p => updateDecision(tx.id, p)} categories={categories} />
                  ))}
                </ReviewSection>

                {/* Credits */}
                <ReviewSection title="Credits / Refunds" count={creditTxs.length} dot="bg-amber-500" defaultOpen>
                  {creditTxs.map(tx => (
                    <CreditRow key={tx.id} tx={tx} decision={decisions[tx.id]}
                      onChange={p => updateDecision(tx.id, p)} />
                  ))}
                </ReviewSection>

                {/* Transfers */}
                <ReviewSection
                  title="Transfers / Payments" count={transferTxs.length} dot="bg-violet-500" defaultOpen
                  onSkipAll={() => setAllInGroup(transferTxs.map(t => t.id), 'skip')}
                >
                  {transferTxs.map(tx => (
                    <TransferRow key={tx.id} tx={tx} decision={decisions[tx.id]}
                      onChange={p => updateDecision(tx.id, p)} categories={categories} />
                  ))}
                </ReviewSection>

                {/* Cross-month */}
                <ReviewSection
                  title="Other month" count={crossTxs.length} dot="bg-blue-500" defaultOpen
                  onSkipAll={() => setAllInGroup(crossTxs.map(t => t.id), 'skip')}
                >
                  {crossTxs.map(tx => (
                    <CrossMonthRow key={tx.id} tx={tx} note={saveMonthNote(months, tx.date, { sheetId, name: monthName })} decision={decisions[tx.id]}
                      onChange={p => updateDecision(tx.id, p)} categories={categories} />
                  ))}
                </ReviewSection>

                {/* Already logged — collapsed by default */}
                <ReviewSection title="Already logged" count={loggedTxs.length} dot="bg-slate-400" defaultOpen={false}>
                  {loggedTxs.map(tx => (
                    <div key={tx.id} className="px-4 py-3 flex items-center justify-between opacity-50">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-bold truncate" style={{ color: 'var(--color-text-secondary)' }}>{tx.matchedVendor || tx.vendor}</p>
                        <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{tx.matchedCategory} · {formatDate(tx.date)}</p>
                      </div>
                      <span className="text-sm font-black tabular-nums" style={{ color: 'var(--color-text-muted)' }}>${tx.amount.toFixed(2)}</span>
                    </div>
                  ))}
                </ReviewSection>
              </div>
            )}

            {/* ── Step: upload ── */}
            {step === 'upload' && (
              <>
                {/* Privacy notice */}
                <div className="flex items-start gap-3 rounded-2xl px-4 py-3" style={{ background: 'oklch(72% 0.17 145 / 8%)', border: '1px solid oklch(72% 0.17 145 / 20%)' }}>
                  <ShieldCheck className="w-4 h-4 flex-shrink-0 mt-0.5" style={{ color: 'var(--color-success)' }} />
                  <p className="text-xs font-medium leading-relaxed" style={{ color: 'var(--color-success)' }}>
                    Your files are read <strong>locally in your browser</strong> and never uploaded to any server. Nothing leaves your device.
                  </p>
                </div>

                {/* How to export CSV — collapsible */}
                <CsvHelpAccordion />

                {/* Drop zone */}
                <div
                  onDragOver={e => { e.preventDefault(); setDragging(true); }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={handleDrop}
                  onClick={() => fileInputRef.current?.click()}
                  className="relative border-2 border-dashed rounded-2xl p-8 text-center cursor-pointer transition-all"
                  style={dragging ? {
                    borderColor: 'var(--color-accent)',
                    background: 'var(--color-accent-subtle)',
                  } : {
                    borderColor: 'var(--sur-15)',
                    background: 'var(--sur-3)',
                  }}
                >
                  <input ref={fileInputRef} type="file" accept=".csv,text/csv,.pdf,application/pdf,.qif,.ofx,.qfx,.mt940,.sta,.mta" multiple onChange={handleFileInput} className="sr-only" />
                  <Upload className="w-8 h-8 mx-auto mb-3 transition-colors" style={{ color: dragging ? 'var(--color-accent-text)' : 'var(--color-text-muted)' }} />
                  <p className="text-sm font-bold" style={{ color: 'var(--color-text-secondary)' }}>
                    Drop CSV or PDF files here, or <span style={{ color: 'var(--color-accent-text)' }}>browse</span>
                  </p>
                  <p className="text-xs mt-1.5" style={{ color: 'var(--color-text-muted)' }}>Chase · Amex · Any bank CSV or PDF · Multiple files supported</p>
                  {parsing && (
                    <div className="absolute inset-0 rounded-2xl flex items-center justify-center" style={{ background: 'oklch(14% 0.010 265 / 70%)' }}>
                      <p className="text-sm font-bold animate-pulse" style={{ color: 'var(--color-accent-text)' }}>Parsing…</p>
                    </div>
                  )}
                </div>

                {/* File list */}
                {hasFiles && (
                  <div className="space-y-2">
                    {files.map(({ file, result }) => (
                      <FileRow
                        key={file.name}
                        file={file}
                        result={result}
                        onRemove={() => removeFile(file.name)}
                        onRetryWithPassword={handleRetryWithPassword}
                      />
                    ))}
                  </div>
                )}

                {/* Summary bar */}
                {hasResults && (
                  <div className="rounded-2xl px-4 py-3 flex items-center justify-between flex-wrap gap-3" style={{ background: 'var(--sur-5)', border: '1px solid var(--sur-8)' }}>
                    <div className="flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4" style={{ color: 'var(--color-success)' }} />
                      <span className="text-sm font-black" style={{ color: 'var(--color-text)' }}>
                        {allTransactions.length} transactions across {files.filter(f => !f.result?.error).length} file{files.filter(f => !f.result?.error).length !== 1 ? 's' : ''}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 text-xs font-bold">
                      <span style={{ color: 'var(--color-success)' }}>{uploadCounts.purchase} purchases</span>
                      {uploadCounts.credit > 0   && <span style={{ color: 'var(--color-warning)' }}>{uploadCounts.credit} credits</span>}
                      {uploadCounts.transfer > 0 && <span style={{ color: 'oklch(72% 0.16 285)' }}>{uploadCounts.transfer} transfers</span>}
                    </div>
                  </div>
                )}

                {dedupError && (
                  <div className="flex items-center gap-2 text-xs font-bold" style={{ color: 'var(--color-danger)' }}>
                    <AlertCircle className="w-4 h-4 flex-shrink-0" /> {dedupError}
                  </div>
                )}
              </>
            )}

          </div>

          {/* Footer */}
          <div
            className="px-6 pb-6 flex gap-3 flex-shrink-0 pt-4"
            style={{ borderTop: '1px solid var(--sur-8)', paddingBottom: 'calc(env(safe-area-inset-bottom) + 1.5rem)' }}
          >
            {step === 'importing' ? (
              <div className="flex-1 py-3 text-center text-xs font-medium" style={{ color: 'var(--color-text-muted)' }}>Please wait…</div>
            ) : step === 'done' ? (
              <button
                onClick={() => { onComplete?.(); onClose(); }}
                className="flex-1 py-3 rounded-2xl text-sm font-bold text-white transition-all"
                style={{ background: 'var(--color-success)' }}
              >
                Done — refresh dashboard
              </button>
            ) : step === 'deduping' ? (
              <div className="flex-1 py-3 text-center text-xs font-medium" style={{ color: 'var(--color-text-muted)' }}>Please wait…</div>
            ) : step === 'deduped' ? (
              <>
                <button
                  onClick={() => setStep('upload')}
                  className="flex-1 py-3 rounded-2xl text-sm font-bold transition-colors"
                  style={{ background: 'var(--sur-8)', color: 'var(--color-text)' }}
                >
                  ← Back
                </button>
                <button
                  onClick={handleReview}
                  disabled={dedupCounts.new === 0 && dedupCounts.credit === 0 && dedupCounts.transfer === 0 && dedupCounts.cross_month === 0}
                  className="flex-1 py-3 rounded-2xl text-sm font-bold text-white transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                  style={{ background: 'var(--color-accent)' }}
                >
                  Review → {(dedupCounts.new + dedupCounts.credit + dedupCounts.transfer + dedupCounts.cross_month) > 0
                    ? `(${dedupCounts.new + dedupCounts.credit + dedupCounts.transfer + dedupCounts.cross_month})`
                    : ''}
                </button>
              </>
            ) : step === 'review' ? (
              <>
                <button
                  onClick={() => setStep('deduped')}
                  className="flex-1 py-3 rounded-2xl text-sm font-bold transition-colors"
                  style={{ background: 'var(--sur-8)', color: 'var(--color-text)' }}
                >
                  ← Back
                </button>
                <button
                  onClick={handleConfirmImport}
                  disabled={importCount === 0}
                  className="flex-1 py-3 rounded-2xl text-sm font-bold text-white transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                  style={{ background: 'var(--color-accent)' }}
                >
                  Import {importCount > 0 ? `${importCount} transaction${importCount !== 1 ? 's' : ''}` : ''} →
                </button>
              </>
            ) : (
              <>
                <button
                  onClick={onClose}
                  className="flex-1 py-3 rounded-2xl text-sm font-bold transition-colors"
                  style={{ background: 'var(--sur-8)', color: 'var(--color-text)' }}
                >
                  Cancel
                </button>
                <button
                  onClick={handleContinue}
                  disabled={!hasResults}
                  className="flex-1 py-3 rounded-2xl text-sm font-bold text-white transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                  style={{ background: 'var(--color-accent)' }}
                >
                  Check against sheets → {allTransactions.length > 0 ? `(${allTransactions.length})` : ''}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
