import type { Metadata } from "next"
import Link from "next/link"
import {
  Telescope, Search, MessageCircle, ChevronRight, Link2, Heart, Users,
  FlaskConical, ArrowRight, Shield, Globe, Zap, Lightbulb, Clock,
  BarChart3, Network, Radio, Scale, Eye,
} from "lucide-react"
import ContactMessageForm from "@/components/about/ContactMessageForm"
import { getSiteConfig } from "@/lib/site/sites"
import { ogImage } from "@/lib/og/metadata"

const title = "About Profound UFO | Profound UFO"
const description =
  "Profound UFO is an open research archive of first-person UFO and UAP encounter accounts, analyzed with transparent, AI-assisted methods. A Project Profound site."

export const metadata: Metadata = {
  title,
  description,
  ...ogImage("/uap/about", { title, description }),
}

/**
 * profoundufo.com/about — the UFO site's own About page. Same layout as the
 * NDE About page (src/app/about/page.tsx), UFO-focused content. Links to
 * pages that only exist on projectprofound.org are absolute.
 */
export default function UfoAboutPage() {
  const { ndeOrigin } = getSiteConfig()

  const sectionHeading = "text-3xl md:text-4xl font-bold text-slate-900 dark:text-slate-100 mb-3"
  const sectionSub = "text-lg text-slate-500 dark:text-slate-400 max-w-2xl mx-auto leading-relaxed"
  const card = "bg-white dark:bg-white/[0.03] rounded-2xl border border-slate-200/60 dark:border-white/10 p-6 md:p-8 hover:shadow-lg transition-all duration-300"
  const fontSerif = { fontFamily: "'Crimson Pro', Georgia, serif" }
  const linkCls = "inline-flex items-center gap-1.5 text-sm font-medium text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 transition-colors"

  const tools = [
    { icon: <Search className="w-5 h-5 text-emerald-600" />, title: "Transcript Search", desc: "Search every analyzed video by keyword or meaning, down to the moment it was said.", href: "/uap/search" },
    { icon: <Clock className="w-5 h-5 text-sky-600" />, title: "Encounter Timeline", desc: "Decades of reported events in one view, from landmark cases to recent sightings.", href: "/uap/timeline" },
    { icon: <Network className="w-5 h-5 text-indigo-600" />, title: "People, Programs & Organizations", desc: "Directories of the witnesses, officials, programs and institutions that come up again and again.", href: "/uap/persons" },
    { icon: <BarChart3 className="w-5 h-5 text-amber-600" />, title: "Intelligence Dashboard", desc: "Patterns across the whole archive: encounter types, evidence strength, entities and effects.", href: "/uap/intelligence" },
    { icon: <Radio className="w-5 h-5 text-rose-600" />, title: "Channel Analytics", desc: "The YouTube channels behind the accounts, scored for content and engagement.", href: "/uap/channels" },
    { icon: <MessageCircle className="w-5 h-5 text-teal-600" />, title: "Research Assistant", desc: "Ask questions in plain language and get answers grounded in the archive, with sources.", href: "/uap/chat" },
  ]

  return (
    <div className="min-h-screen bg-background">
      {/* ── Hero ── */}
      <section className="relative overflow-hidden border-b border-slate-200/60 dark:border-white/10 bg-gradient-to-b from-emerald-50/60 to-background dark:from-emerald-950/20">
        <div
          className="absolute inset-0 opacity-[0.04] dark:opacity-[0.06]"
          style={{ backgroundImage: "radial-gradient(circle, #16a34a 1px, transparent 1px)", backgroundSize: "32px 32px" }}
        />
        <div className="relative container mx-auto px-4 py-20 md:py-28 max-w-4xl text-center">
          <p className="text-sm font-semibold uppercase tracking-widest text-emerald-600 dark:text-emerald-400 mb-4">About Profound UFO</p>
          <h1
            className="text-4xl md:text-5xl lg:text-6xl font-bold text-slate-900 dark:text-slate-100 mb-6 leading-tight"
            style={fontSerif}
          >
            Taking UFO Encounters{" "}
            <em className="bg-gradient-to-r from-emerald-500 to-cyan-500 bg-clip-text text-transparent not-italic">
              Seriously
            </em>
            , With Data
          </h1>
          <p className="text-lg md:text-xl text-slate-600 dark:text-slate-400 max-w-3xl mx-auto leading-relaxed">
            Thousands of people have described seeing or encountering something they cannot explain.
            Profound UFO collects those first-person accounts and the research around them, and analyzes
            them with methods that are transparent, repeatable and open to everyone.
          </p>
        </div>
      </section>

      <div className="container mx-auto px-4 max-w-6xl">

        {/* ── Why This Matters ── */}
        <section className="py-16 md:py-20 scroll-mt-20">
          <div className="text-center mb-12">
            <h2 className={sectionHeading} style={fontSerif}>Why This Matters, Right Now</h2>
          </div>
          <div className={`${card} max-w-4xl mx-auto`}>
            <div className="prose prose-lg max-w-none text-slate-600 dark:text-slate-300 space-y-5 leading-relaxed">
              <p>
                The subject has moved from the margins into the mainstream. Congress has held public hearings
                on unidentified anomalous phenomena, the U.S. government has set up an office to study them,
                and former officials and military witnesses are speaking on the record.
              </p>
              <p>
                Yet most of what people actually report lives in long interviews and videos scattered across
                the internet: hard to search, hard to compare, and easy to dismiss or to sensationalize.
              </p>
              <p>
                For many witnesses an encounter is disorienting, and talking about it can be isolating. They
                deserve to be heard carefully, without ridicule and without hype.
              </p>
              <p className="text-slate-800 dark:text-slate-100 font-medium">
                Profound UFO exists to put these accounts side by side and let the patterns, and the open
                questions, speak for themselves.
              </p>
            </div>
          </div>
        </section>

        {/* ── What We Analyze ── */}
        <section className="py-16 md:py-20 scroll-mt-20">
          <div className="text-center mb-12">
            <h2 className={sectionHeading} style={fontSerif}>What We Analyze</h2>
            <p className={sectionSub}>
              We focus on <strong>first-person testimony</strong> and the investigative research that surrounds
              it, drawn from thousands of publicly available videos.
            </p>
          </div>

          <div className={`${card} border-l-[3px] border-l-emerald-500/60 max-w-4xl mx-auto`}>
            <div className="flex items-start gap-4 mb-5">
              <div className="w-12 h-12 rounded-xl bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center shrink-0">
                <Telescope className="w-6 h-6 text-emerald-600 dark:text-emerald-400" />
              </div>
              <div>
                <h3 className="text-xl font-bold text-slate-900 dark:text-slate-100" style={fontSerif}>
                  22 research dimensions per video
                </h3>
                <span className="inline-block mt-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-400">
                  Transcribed, summarized and scored
                </span>
              </div>
            </div>
            <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed mb-4">
              Every video is transcribed and analyzed across 22 dimensions, including the{" "}
              <strong>Evidence Strength Scale</strong>, <strong>contact depth</strong>, the{" "}
              <strong>Hynek close-encounter classification</strong>, entity descriptions, physical and
              psychological effects, and lasting transformation.
            </p>
            <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed mb-5">
              Named people, events, programs and organizations are linked into profiles, and people of
              interest get a documented credibility score, so you can follow a thread across hundreds of
              independent sources.
            </p>
            <Link href="/uap/methodology" className={linkCls}>
              Read our methodology <ArrowRight className="w-4 h-4" />
            </Link>
          </div>
        </section>

        {/* ── Research Tools ── */}
        <section className="py-16 md:py-20 scroll-mt-20">
          <div className="text-center mb-12">
            <h2 className={sectionHeading} style={fontSerif}>Research Tools</h2>
            <p className={sectionSub}>Free for everyone. No account needed to explore.</p>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {tools.map((t) => (
              <Link key={t.title} href={t.href} className={`${card} group block`}>
                <div className="w-10 h-10 rounded-xl bg-slate-100 dark:bg-white/5 flex items-center justify-center mb-4">
                  {t.icon}
                </div>
                <h3 className="font-bold text-slate-900 dark:text-slate-100 mb-1.5" style={fontSerif}>{t.title}</h3>
                <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed mb-3">{t.desc}</p>
                <span className="inline-flex items-center gap-1 text-sm font-medium text-emerald-600 dark:text-emerald-400 group-hover:gap-2 transition-all">
                  Open <ChevronRight className="w-4 h-4" />
                </span>
              </Link>
            ))}
          </div>
        </section>

        {/* ── Part of Project Profound ── */}
        <section className="py-16 md:py-20 scroll-mt-20">
          <div className={`${card} border-t-[3px] border-t-amber-400/60 max-w-4xl mx-auto`}>
            <div className="flex items-start gap-4 mb-5">
              <div className="w-12 h-12 rounded-xl bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center shrink-0">
                <Link2 className="w-6 h-6 text-amber-600 dark:text-amber-400" />
              </div>
              <div>
                <h3 className="text-xl font-bold text-slate-900 dark:text-slate-100" style={fontSerif}>
                  Part of Project Profound
                </h3>
                <span className="inline-block mt-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400">
                  Our sister site studies near-death experiences
                </span>
              </div>
            </div>
            <p className="text-slate-500 dark:text-slate-400 leading-relaxed mb-3">
              Profound UFO is the UFO and UAP research site of Project Profound, which analyzes thousands
              of first-person near-death experiences. When the two are studied side by side, striking
              overlaps appear:
            </p>
            <div className="grid sm:grid-cols-2 md:grid-cols-3 gap-3 mt-5">
              {[
                "Beings of light / luminous entities",
                "Time distortion & non-linearity",
                "Telepathic communication",
                "Information downloads",
                "Unconditional love & unity",
                "Lasting worldview transformation",
              ].map((item) => (
                <div key={item} className="flex items-start gap-2 text-sm text-slate-600 dark:text-slate-300">
                  <Zap className="w-3.5 h-3.5 text-amber-500 mt-0.5 shrink-0" />
                  {item}
                </div>
              ))}
            </div>
            <div className="mt-6 flex flex-wrap gap-x-6 gap-y-2">
              <a href={`${ndeOrigin}/research/cross-domain`} className="inline-flex items-center gap-1.5 text-sm font-medium text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 transition-colors">
                Explore cross-domain research <ArrowRight className="w-4 h-4" />
              </a>
              <a href={ndeOrigin} className="inline-flex items-center gap-1.5 text-sm font-medium text-violet-600 dark:text-violet-400 hover:text-violet-700 dark:hover:text-violet-300 transition-colors">
                Visit Project Profound <ArrowRight className="w-4 h-4" />
              </a>
              <a href={`${ndeOrigin}/about/founder`} className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors">
                Meet the founder <ArrowRight className="w-4 h-4" />
              </a>
            </div>
          </div>
        </section>

        {/* ── Values ── */}
        <section className="py-16 md:py-20 scroll-mt-20">
          <div className="text-center mb-12">
            <h2 className={sectionHeading} style={fontSerif}>How We Work</h2>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-6 max-w-5xl mx-auto">
            {[
              { icon: <FlaskConical className="w-4 h-4 text-blue-600" />, title: "Show Our Work", desc: "Published methodology, documented scales and scores you can trace back to the source." },
              { icon: <Scale className="w-4 h-4 text-emerald-600" />, title: "Evidence, Graded", desc: "Not every account is equal. We rate evidence strength openly instead of treating all claims alike." },
              { icon: <Shield className="w-4 h-4 text-violet-600" />, title: "Intellectual Honesty", desc: "We don't know what these phenomena are. We present the data and the uncertainty." },
              { icon: <Eye className="w-4 h-4 text-rose-600" />, title: "Respect for Witnesses", desc: "Every account is a person. No ridicule, no hype." },
              { icon: <Lightbulb className="w-4 h-4 text-amber-600" />, title: "Open Access", desc: "The archive and its tools are free, so anyone can check our conclusions." },
              { icon: <Globe className="w-4 h-4 text-teal-600" />, title: "Many Sources", desc: "Researchers, journalists, officials and experiencers, across channels and decades." },
            ].map((v) => (
              <div key={v.title} className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-lg bg-slate-100 dark:bg-white/5 flex items-center justify-center shrink-0">{v.icon}</div>
                <div>
                  <h4 className="font-semibold text-slate-900 dark:text-slate-100 text-sm mb-0.5">{v.title}</h4>
                  <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">{v.desc}</p>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* ── Support ── */}
        <section className="py-16 md:py-20 scroll-mt-20">
          <div className={`${card} max-w-4xl mx-auto border-t-[3px] border-t-emerald-400/60 text-center`}>
            <h2 className="text-2xl md:text-3xl font-bold text-slate-900 dark:text-slate-100 mb-3" style={fontSerif}>Support the Research</h2>
            <p className="text-slate-500 dark:text-slate-400 leading-relaxed max-w-2xl mx-auto mb-6">
              Profound UFO is built by a small team. Your support pays for the computing and AI analysis
              that keeps the archive growing, re-analyzed as models improve, and free for everyone.
            </p>
            <a
              href="https://www.gofundme.com/f/project-profound"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 px-8 py-3 rounded-full bg-emerald-600 text-white font-medium hover:bg-emerald-700 transition-colors shadow-lg shadow-emerald-600/20"
            >
              <Heart className="w-5 h-5" />
              Support the Mission
            </a>
          </div>
        </section>

        {/* ── Get Involved ── */}
        <section id="connect" className="py-16 md:py-20 scroll-mt-20">
          <div className="text-center mb-12">
            <h2 className={sectionHeading} style={fontSerif}>Get Involved</h2>
            <p className={sectionSub}>
              Researchers, creators, witnesses, or simply curious. We&apos;d love to hear from you.
            </p>
          </div>

          <div className="grid md:grid-cols-2 gap-6 max-w-4xl mx-auto mb-10">
            {[
              { icon: <MessageCircle className="w-5 h-5 text-blue-600" />, bg: "bg-blue-100 dark:bg-blue-900/30", title: "Share Feedback", desc: "Tell us what's working, what's not, and what you want to see next." },
              { icon: <Users className="w-5 h-5 text-violet-600" />, bg: "bg-violet-100 dark:bg-violet-900/30", title: "Collaborate", desc: "Researchers, investigators and content creators: let's work together." },
              { icon: <Telescope className="w-5 h-5 text-emerald-600" />, bg: "bg-emerald-100 dark:bg-emerald-900/30", title: "Suggest Channels", desc: "Know a channel with strong first-person UFO or UAP testimony? Let us know." },
              { icon: <Heart className="w-5 h-5 text-rose-600" />, bg: "bg-rose-100 dark:bg-rose-900/30", title: "Share Your Encounter", desc: "If you've had an encounter and want it to be part of the research, reach out." },
            ].map((item) => (
              <div key={item.title} className="flex items-start gap-4 p-4 rounded-xl bg-slate-50 dark:bg-white/[0.02] border border-slate-100 dark:border-white/5">
                <div className={`w-10 h-10 rounded-xl ${item.bg} flex items-center justify-center shrink-0`}>
                  {item.icon}
                </div>
                <div>
                  <h4 className="font-semibold text-slate-900 dark:text-slate-100 text-sm mb-0.5">{item.title}</h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400">{item.desc}</p>
                </div>
              </div>
            ))}
          </div>

          <div className="max-w-2xl mx-auto">
            <div className={card}>
              <h3 className="text-xl font-bold text-slate-900 dark:text-slate-100 mb-6 text-center" style={fontSerif}>
                Send Us a Message
              </h3>
              <ContactMessageForm
                site="ufo"
                placeholder="Feedback, collaboration ideas, channel suggestions, your encounter, or anything else..."
              />
            </div>
          </div>
        </section>
      </div>
    </div>
  )
}
