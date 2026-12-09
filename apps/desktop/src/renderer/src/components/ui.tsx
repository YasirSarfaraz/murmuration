import { forwardRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes, type KeyboardEvent } from 'react';
import { Dialog, Switch as RSwitch, Tooltip as RTooltip } from 'radix-ui';
import { Loader2, X } from 'lucide-react';
import { cn } from '../lib/format';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'subtle';
type Size = 'xs' | 'sm' | 'md';

const VARIANT: Record<Variant, string> = {
  primary: 'bg-accent-strong text-accent-fg hover:brightness-110 border border-transparent shadow-[0_4px_10px_color-mix(in_srgb,var(--accent-strong)_30%,transparent)]',
  secondary: 'bg-panel text-fg border border-border hover:border-border-strong shadow-[var(--shadow-card)]',
  ghost: 'bg-transparent text-muted hover:text-fg hover:bg-panel-2 border border-transparent',
  danger: 'bg-danger-soft text-danger border border-danger/30 hover:bg-danger hover:text-white',
  subtle: 'bg-accent-soft text-accent border border-accent/20 hover:bg-accent/15',
};
const SIZE: Record<Size, string> = {
  xs: 'h-6 px-2 text-[11.5px] gap-1 rounded-[8px]',
  sm: 'h-7 px-2.5 text-[12.5px] gap-1.5 rounded-[9px]',
  md: 'h-9 px-3.5 text-[13px] gap-2 rounded-[11px]',
};
/** Press feedback: 160 ms strong ease-out to 97 % (fast enough to feel like the button heard you). */
const MOTION = 'transition-[transform,background-color,border-color,color,box-shadow,filter] duration-[160ms] ease-[var(--ease-out)] active:scale-[0.97]';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  icon?: ReactNode;
  loading?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'sm', icon, loading, className, children, disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      className={cn(
        'inline-flex items-center justify-center font-medium whitespace-nowrap select-none disabled:opacity-50 disabled:pointer-events-none',
        MOTION,
        VARIANT[variant],
        SIZE[size],
        className,
      )}
      disabled={disabled || loading}
      {...rest}
    >
      {loading ? <Loader2 className="size-3.5 animate-spin" /> : icon}
      {children}
    </button>
  );
});

export function IconButton({ label, children, className, active, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }) {
  return (
    <Tip label={label}>
      <button
        aria-label={label}
        className={cn(
          'inline-flex size-7 items-center justify-center rounded-[9px] text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-40',
          MOTION,
          active && 'bg-panel-2 text-fg',
          className,
        )}
        {...rest}
      >
        {children}
      </button>
    </Tip>
  );
}

type Tone = 'neutral' | 'accent' | 'success' | 'warn' | 'danger' | 'info';
const TONE: Record<Tone, string> = {
  neutral: 'bg-panel-2 text-muted border-border',
  accent: 'bg-accent-soft text-accent border-accent/20',
  success: 'bg-success-soft text-success border-success/25',
  warn: 'bg-warn-soft text-warn border-warn/30',
  danger: 'bg-danger-soft text-danger border-danger/30',
  info: 'bg-info-soft text-info border-info/25',
};

export function Badge({ tone = 'neutral', children, className, dot }: { tone?: Tone; children: ReactNode; className?: string; dot?: boolean }) {
  return (
    <span className={cn('inline-flex h-[19px] items-center gap-1 rounded-full border px-2 text-[11px] font-medium whitespace-nowrap', TONE[tone], className)}>
      {dot && <span className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

export function Card({ children, className, ...rest }: { children: ReactNode; className?: string } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn('rounded-[14px] border border-border bg-panel shadow-[var(--shadow-card)]', className)} {...rest}>
      {children}
    </div>
  );
}

export function SectionTitle({ children, action, className }: { children: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn('mb-2 flex items-center justify-between', className)}>
      <h3 className="text-[11px] font-semibold tracking-[0.08em] text-faint uppercase">{children}</h3>
      {action}
    </div>
  );
}

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...rest }, ref) {
  return (
    <input
      ref={ref}
      className={cn(
        'h-8 w-full rounded-lg border border-border bg-bg-sunken px-2.5 text-[13px] text-fg placeholder:text-faint focus:border-accent/60 focus:outline-none',
        className,
      )}
      {...rest}
    />
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...rest }, ref) {
  return (
    <textarea
      ref={ref}
      className={cn(
        'w-full resize-none rounded-lg border border-border bg-bg-sunken px-3 py-2 text-[13px] text-fg placeholder:text-faint focus:border-accent/60 focus:outline-none',
        className,
      )}
      {...rest}
    />
  );
});

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn('h-8 rounded-lg border border-border bg-bg-sunken px-2 text-[13px] text-fg focus:border-accent/60 focus:outline-none', className)}
      {...rest}
    >
      {children}
    </select>
  );
}

/** A switch always has an accessible name: its visible label, or `ariaLabel` when it stands alone. */
export function Switch({ checked, onChange, label, disabled, ariaLabel }: { checked: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean; ariaLabel?: string }) {
  return (
    <label className={cn('inline-flex cursor-pointer items-center gap-2 text-[13px]', disabled && 'cursor-not-allowed opacity-50')}>
      <RSwitch.Root
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        aria-label={label ? undefined : ariaLabel}
        className="relative h-5 w-9 shrink-0 rounded-full bg-track transition-colors duration-200 ease-[var(--ease-out)] data-[state=checked]:bg-accent-strong"
      >
        <RSwitch.Thumb className="block size-4 translate-x-0.5 rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,.25)] transition-transform duration-200 ease-[var(--ease-out)] data-[state=checked]:translate-x-[18px]" />
      </RSwitch.Root>
      {label && <span>{label}</span>}
    </label>
  );
}

export function Tip({ label, children, side = 'top' }: { label: ReactNode; children: ReactNode; side?: 'top' | 'bottom' | 'left' | 'right' }) {
  return (
    <RTooltip.Provider delayDuration={350}>
      <RTooltip.Root>
        <RTooltip.Trigger asChild>{children}</RTooltip.Trigger>
        <RTooltip.Portal>
          <RTooltip.Content
            side={side}
            sideOffset={6}
            className="z-50 max-w-xs rounded-md border border-border bg-bg-elev px-2 py-1 text-[11.5px] text-fg shadow-lg"
          >
            {label}
          </RTooltip.Content>
        </RTooltip.Portal>
      </RTooltip.Root>
    </RTooltip.Provider>
  );
}

export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  width = 'max-w-2xl',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-overlay fixed inset-0 z-40 bg-black/45 backdrop-blur-[3px]" />
        <Dialog.Content
          className={cn(
            'modal-content fixed inset-0 z-50 m-auto flex h-fit max-h-[88vh] w-[92vw] flex-col rounded-[22px] border border-border bg-panel shadow-[var(--shadow-pop)]',
            width,
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
            <div>
              <Dialog.Title className="text-[15px] font-semibold">{title}</Dialog.Title>
              {description && <Dialog.Description className="mt-0.5 text-[12.5px] text-muted">{description}</Dialog.Description>}
            </div>
            <Dialog.Close className="rounded-md p-1 text-muted hover:bg-panel-2 hover:text-fg" aria-label="Close">
              <X className="size-4" />
            </Dialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
          {footer && <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * View switcher with tab semantics. The content it switches is rendered by the caller, so there is no aria-controls
 * (an id pointing at a panel that does not exist is invalid). Arrow keys move between tabs (roving tabindex).
 */
export function Tabs({ value, onValueChange, tabs, className }: { value: string; onValueChange: (v: string) => void; tabs: { value: string; label: ReactNode }[]; className?: string }) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const i = tabs.findIndex((t) => t.value === value);
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]!;
    onValueChange(next.value);
    (e.currentTarget.querySelector(`[data-value="${CSS.escape(next.value)}"]`) as HTMLElement | null)?.focus();
  };
  return (
    <div role="tablist" className={cn('flex items-center gap-1', className)} onKeyDown={onKeyDown}>
      {tabs.map((t) => (
        <button
          key={t.value}
          role="tab"
          data-value={t.value}
          aria-selected={t.value === value}
          tabIndex={t.value === value ? 0 : -1}
          onClick={() => onValueChange(t.value)}
          className={cn('h-7 rounded-md px-2.5 text-[12.5px] font-medium transition-colors duration-150', t.value === value ? 'bg-panel-2 text-fg' : 'text-muted hover:text-fg')}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn('size-4 animate-spin text-muted', className)} />;
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
      {icon && <div className="mb-1 text-faint">{icon}</div>}
      <div className="text-[14px] font-semibold">{title}</div>
      {children && <div className="max-w-md text-[12.5px] text-muted">{children}</div>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function Meter({ value, tone }: { value: number; tone?: 'accent' | 'warn' | 'danger' }) {
  const t = tone ?? (value >= 90 ? 'danger' : value >= 70 ? 'warn' : 'accent');
  const color = t === 'danger' ? 'bg-danger' : t === 'warn' ? 'bg-warn' : 'bg-accent';
  return (
    <div className="h-[5px] w-full overflow-hidden rounded-[3px] bg-track">
      <div className={cn('h-full rounded-[3px] transition-[width] duration-[400ms] ease-[var(--ease-out)]', color)} style={{ width: `${Math.max(2, Math.min(100, value))}%` }} />
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-border bg-panel-2 px-1 font-mono text-[10.5px] text-muted">{children}</kbd>;
}

export function Field({ label, hint, children, className }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={cn('block', className)}>
      <span className="mb-1 block text-[12px] font-medium text-muted">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11.5px] text-faint">{hint}</span>}
    </label>
  );
}
