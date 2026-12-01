/**
 * Profound UFO wordmark — a text placeholder until the final logo is chosen
 * (concepts were generated 2026-12; swap this for the chosen image then).
 */
export default function UfoWordmark({ className = "" }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-2 ${className}`} aria-label="Profound UFO">
      <svg viewBox="0 0 32 32" className="h-full w-auto" aria-hidden="true">
        <circle cx="16" cy="16" r="14" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-slate-400 dark:text-slate-500" />
        <circle cx="16" cy="16" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-slate-300 dark:text-slate-600" />
        <circle cx="16" cy="16" r="3.5" className="fill-green-600 dark:fill-green-500" />
      </svg>
      <span className="font-serif text-xl font-semibold tracking-tight text-slate-900 dark:text-white leading-none">
        Profound <span className="text-green-700 dark:text-green-500">UFO</span>
      </span>
    </span>
  )
}
