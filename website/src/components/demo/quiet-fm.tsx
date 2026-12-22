"use client";

/**
 * QuietFmSite — the quiet.fm page inside the browser mockup: a talk-radio
 * stream mixed far too quietly (−33 dBFS), the classic use case for the
 * extension's volume boost.
 */

import { useEffect, useRef } from "react";
import { Radio, MoonStar, SignalHigh, Archive, Headphones, Waves } from "lucide-react";
import { cn } from "@/lib/utils";
import { VolumeEngine } from "@/lib/volume-control/engine";
import { useExtensionStore } from "@/lib/volume-control/store";
import type { MediaItem } from "@/lib/volume-control/store";
import { asset } from "@/lib/asset-path";
import { SiteNav } from "./playground";

const STREAM: MediaItem = {
  id: "quiet-fm-stream",
  name: "Late Night Talk — Episode 214",
  url: asset("/samples/quiet-fm-talk.mp3"),
  kind: "audio",
  isObjectUrl: false,
};

const ARCHIVE_EPISODES: Array<{
  id: string;
  ep: string;
  title: string;
  date: string;
  tag: string;
  description: string;
  url: string;
  icon: "radio" | "waves" | "headphones";
}> = [
  {
    id: "quiet-fm-ep-213",
    ep: "Ep. 213",
    title: "The Unmastered Phone-In (Very Quiet Tape)",
    date: "Last week",
    tag: "−33 dBFS · try boosting to +32 dB",
    description:
      "The original raw voice recording straight off the desk before anyone touched the fader. Crank Volume Control up to hear it clearly.",
    url: asset("/samples/quiet-fm-talk.mp3"),
    icon: "radio",
  },
  {
    id: "quiet-fm-ep-212",
    ep: "Ep. 212",
    title: "Why Broadcast Music Jumps in Volume",
    date: "2 weeks ago",
    tag: "wide dynamics · try Normalize",
    description:
      "A quiet intro that suddenly erupts into a loud chorus — ideal for testing Music vs. Adaptive loudness normalization.",
    url: asset("/samples/dynamic-music.mp3"),
    icon: "waves",
  },
  {
    id: "quiet-fm-ep-211",
    ep: "Ep. 211",
    title: "Broken Stereo Feed (Hard Left / Right)",
    date: "3 weeks ago",
    tag: "alternating L/R · try Mono",
    description:
      "One of those classic late-night feeds that bounces between ears. Switch on Mono in the popup to center it on both sides.",
    url: asset("/samples/stereo-pingpong.mp3"),
    icon: "headphones",
  },
];

function ArchiveAudio({ src }: { src: string }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const node = audioRef.current;
    if (!node) return;
    const engine = VolumeEngine.getInstance();
    engine.attach(node);
    return () => engine.detach(node);
  }, []);
  return (
    <audio
      ref={audioRef}
      src={src}
      controls
      suppressHydrationWarning
      className="w-full mt-3"
    />
  );
}

export function QuietFmSite({ browserDark }: { browserDark: boolean }) {
  const siteUrl = useExtensionStore((s) => s.site.url);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  let pathname = "/late-night";
  try {
    pathname = new URL(siteUrl).pathname;
  } catch {
    /* ignore */
  }
  const isArchive = pathname.startsWith("/late-night/archive");

  useEffect(() => {
    if (isArchive) return;
    const node = audioRef.current;
    if (!node) return;
    const engine = VolumeEngine.getInstance();
    engine.attach(node);
    return () => engine.detach(node);
  }, [isArchive]);

  return (
    <div className={cn("min-h-full", browserDark ? "bg-[#141216] text-zinc-200" : "bg-[#1c1917] text-stone-100")}>
      <header className={cn("border-b px-6 py-4", browserDark ? "border-zinc-800 bg-[#1d1a20]" : "border-stone-800 bg-[#241f22]")}>
        <div className="max-w-3xl mx-auto flex items-center gap-3">
          <span className="w-9 h-9 rounded-lg bg-amber-500/15 text-amber-400 grid place-items-center shrink-0">
            {isArchive ? <Archive className="w-5 h-5" /> : <MoonStar className="w-5 h-5" />}
          </span>
          <div>
            <h1 className="text-lg font-semibold leading-tight">
              {isArchive ? "Quiet FM — Episode Archive" : "Quiet FM — Late Night Talk"}
            </h1>
            <p className="text-xs text-stone-400">
              {isArchive
                ? "quiet.fm/late-night/archive · past recordings & audio stress tests"
                : "quiet.fm/radio · broadcasting to insomniacs since 1998"}
            </p>
          </div>
          <SiteNav browserDark={browserDark} />
        </div>
      </header>

      {isArchive ? (
        <main className="max-w-3xl mx-auto px-6 py-6 space-y-4">
          <div className={cn("rounded-xl border px-4 py-3 text-xs text-stone-400 leading-relaxed", browserDark ? "border-zinc-800 bg-[#1d1a20]" : "border-stone-800 bg-[#241f22]")}>
            Past episodes live at <span className="text-amber-400 font-mono">quiet.fm/late-night/archive</span>.
            Create a path-scoped profile in Settings to give the archive a different default boost,
            Mono, or Normalize setting than the live broadcast tab.
          </div>
          {ARCHIVE_EPISODES.map((item) => (
            <article
              key={item.id}
              className={cn("rounded-2xl border p-5", browserDark ? "border-zinc-800 bg-[#1d1a20]" : "border-stone-800 bg-[#241f22]")}
            >
              <div className="flex items-start gap-3">
                <span className="w-10 h-10 rounded-full bg-amber-500/15 text-amber-400 grid place-items-center shrink-0 mt-0.5">
                  {item.icon === "waves" ? (
                    <Waves className="w-4 h-4" />
                  ) : item.icon === "headphones" ? (
                    <Headphones className="w-4 h-4" />
                  ) : (
                    <Radio className="w-4 h-4" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[11px] uppercase tracking-wider font-semibold text-amber-400">
                      {item.ep}
                    </span>
                    <span className="text-[11px] text-stone-500">· {item.date}</span>
                    <span className="text-[11px] text-stone-400">· {item.tag}</span>
                  </div>
                  <h2 className="text-base font-semibold mt-0.5">{item.title}</h2>
                  <p className="text-xs text-stone-400 mt-1 leading-relaxed">{item.description}</p>
                </div>
              </div>
              <ArchiveAudio src={item.url} />
            </article>
          ))}
        </main>
      ) : (
        <main className="max-w-3xl mx-auto px-6 py-6 space-y-6">
          <article className={cn("rounded-2xl border p-6", browserDark ? "border-zinc-800 bg-[#1d1a20]" : "border-stone-800 bg-[#241f22]")}>
            <div className="flex items-center gap-4">
              <span className="relative w-14 h-14 rounded-full bg-amber-500/15 text-amber-400 grid place-items-center shrink-0">
                <Radio className="w-6 h-6" />
                <span className="absolute inset-0 rounded-full border border-amber-400/30 animate-ping" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="text-xs uppercase tracking-widest text-amber-400/90 font-semibold">Now streaming</p>
                <h2 className="text-base font-semibold truncate">Why is everything on the internet a different volume?</h2>
                <p className="text-xs text-stone-400 mt-0.5">with your host, The Quiet Broadcaster</p>
              </div>
            </div>

            <div className="mt-5">
              <audio
                ref={audioRef}
                src={STREAM.url}
                controls
                loop
                suppressHydrationWarning
                className="w-full"
              />
              <p className="text-[11px] text-stone-500 mt-2 flex items-center gap-1.5">
                <SignalHigh className="w-3.5 h-3.5" aria-hidden="true" />
                Stream mastered at −33 dBFS — crank the extension up to +32 dB and keep your
                system volume comfortable.
              </p>
            </div>
          </article>

          <section className="grid sm:grid-cols-2 gap-4">
            <div className={cn("rounded-xl border p-4", browserDark ? "border-zinc-800 bg-[#1d1a20]" : "border-stone-800 bg-[#241f22]")}>
              <h3 className="text-sm font-semibold mb-1.5">Tonight&apos;s topic</h3>
              <p className="text-xs text-stone-400 leading-relaxed">
                Loudness wars, the EBU R128 standard, and why your podcast app normalizes
                everything except the one podcast you actually listen to.
              </p>
            </div>
            <div className={cn("rounded-xl border p-4", browserDark ? "border-zinc-800 bg-[#1d1a20]" : "border-stone-800 bg-[#241f22]")}>
              <h3 className="text-sm font-semibold mb-1.5">Try this</h3>
              <p className="text-xs text-stone-400 leading-relaxed">
                Enable <span className="text-amber-400">Remember</span> on this site, set a boost,
                then switch tabs — quiet.fm keeps its settings while demo.local stays at 0 dB. Or
                create a path-scoped profile in Settings (e.g. <em>quiet.fm/late-night/archive</em>)
                and use the site menu above: remembered settings follow the URL path, exactly like
                the real extension.
              </p>
            </div>
          </section>
        </main>
      )}
    </div>
  );
}
