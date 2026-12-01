"use client"

import { useState, useEffect, type FormEvent } from "react"

/**
 * "Send Us a Message" form for the About pages of both sites. Posts to
 * /api/contact; `site` tags the email subject so messages from
 * profoundufo.com are told apart from projectprofound.org ones.
 */
export default function ContactMessageForm({
  site = "nde",
  placeholder = "Feedback, collaboration ideas, channel suggestions, or anything else...",
}: {
  site?: "nde" | "ufo"
  placeholder?: string
}) {
  const [formData, setFormData] = useState({ fullName: "", email: "", message: "" })
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submitStatus, setSubmitStatus] = useState<"idle" | "success" | "error">("idle")
  const [isClient, setIsClient] = useState(false)

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- render the form only after hydration (unchanged from the original About page)
    setIsClient(true)
  }, [])

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setIsSubmitting(true)
    setSubmitStatus("idle")

    try {
      const res = await fetch("/api/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: formData.fullName,
          email: formData.email,
          message: formData.message,
          site,
        }),
      })

      if (res.ok) {
        setSubmitStatus("success")
        setFormData({ fullName: "", email: "", message: "" })
      } else {
        setSubmitStatus("error")
      }
    } catch (error) {
      console.error("[contact] submission error:", error)
      setSubmitStatus("error")
    } finally {
      setIsSubmitting(false)
    }
  }

  const input =
    "w-full px-4 py-2.5 bg-slate-50 dark:bg-white/5 border border-slate-200 dark:border-white/10 rounded-xl text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40 focus:border-blue-400 transition-all"

  if (!isClient) return null

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      <div>
        <label htmlFor="fullName" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">Full Name</label>
        <input
          type="text" id="fullName" required
          value={formData.fullName}
          onChange={(e) => setFormData({ ...formData, fullName: e.target.value })}
          placeholder="Your name"
          className={input}
        />
      </div>
      <div>
        <label htmlFor="email" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">Email Address</label>
        <input
          type="email" id="email" required
          value={formData.email}
          onChange={(e) => setFormData({ ...formData, email: e.target.value })}
          placeholder="you@example.com"
          className={input}
        />
      </div>
      <div>
        <label htmlFor="message" className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">Your Message</label>
        <textarea
          id="message" required
          value={formData.message}
          onChange={(e) => setFormData({ ...formData, message: e.target.value })}
          placeholder={placeholder}
          rows={5}
          className={`${input} resize-none`}
        />
      </div>
      <button
        type="submit" disabled={isSubmitting}
        className="w-full py-3 bg-slate-900 dark:bg-blue-600 text-white font-medium rounded-xl hover:bg-slate-800 dark:hover:bg-blue-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {isSubmitting ? "Sending..." : "Send Message"}
      </button>
      {submitStatus === "success" && (
        <p className="text-emerald-600 dark:text-emerald-400 text-center text-sm font-medium">Thank you! Your message has been sent successfully.</p>
      )}
      {submitStatus === "error" && (
        <p className="text-red-600 dark:text-red-400 text-center text-sm font-medium">Sorry, there was an error sending your message. Please try again.</p>
      )}
    </form>
  )
}
