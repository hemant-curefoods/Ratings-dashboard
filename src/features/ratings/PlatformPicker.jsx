import { useEffect, useRef, useState } from "react";
import { C, FONT } from "../../theme";
import swiggyLogo from "../../assets/platforms/swiggy.png";
import zomatoLogo from "../../assets/platforms/zomato.png";

// Swiggy and Zomato ratings are separate datasets (own outlet master + reviews tables
// each, never merged). The Ratings tab opens on this picker; once inside, the switcher
// in the header's top-right corner moves between them.
const RATINGS_PLATFORMS = [
  { key: "swiggy", label: "Swiggy", logo: swiggyLogo },
  { key: "zomato", label: "Zomato", logo: zomatoLogo },
];

const platformOf = (key) => RATINGS_PLATFORMS.find((p) => p.key === key);

// Landing screen: both logos, centered.
export function PlatformPicker({ onPick }) {
  return (
    <div style={{ minHeight: "60vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 28, fontFamily: FONT }}>
      <div style={{ fontSize: 15, fontWeight: 700, color: C.muted }}>Choose a platform to view ratings</div>
      <div style={{ display: "flex", gap: 28, flexWrap: "wrap", justifyContent: "center" }}>
        {RATINGS_PLATFORMS.map((p) => (
          <button
            key={p.key}
            onClick={() => onPick(p.key)}
            aria-label={`${p.label} ratings`}
            style={{
              width: 200,
              height: 200,
              borderRadius: 24,
              border: `1.5px solid ${C.border}`,
              backgroundColor: "#ffffff",
              cursor: "pointer",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 16,
              fontFamily: FONT,
              boxShadow: "0 4px 18px rgba(19, 38, 100, 0.08)",
              transition: "transform 0.12s ease, box-shadow 0.12s ease",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.transform = "translateY(-3px)";
              e.currentTarget.style.boxShadow = "0 10px 26px rgba(19, 38, 100, 0.16)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = "none";
              e.currentTarget.style.boxShadow = "0 4px 18px rgba(19, 38, 100, 0.08)";
            }}
          >
            <img src={p.logo} alt="" style={{ width: 96, height: 96, objectFit: "contain", borderRadius: 20 }} />
            <span style={{ fontSize: 16, fontWeight: 800, color: C.primary }}>{p.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

// Header top-right: the current platform's logo; click for a dropdown to switch.
export function PlatformSwitcher({ platform, onChange }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const current = platformOf(platform);

  useEffect(() => {
    if (!open) return;
    const handler = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  if (!current) return null;
  return (
    <div ref={ref} style={{ position: "relative", fontFamily: FONT }}>
      <button
        onClick={() => setOpen((o) => !o)}
        title={current.label}
        aria-haspopup="listbox"
        aria-expanded={open}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          padding: 2,
          border: "none",
          background: "none",
          cursor: "pointer",
          fontFamily: FONT,
        }}
      >
        <img src={current.logo} alt={current.label} style={{ width: 22, height: 22, objectFit: "contain", borderRadius: 5 }} />
        <span style={{ fontSize: 8, color: C.muted }}>{open ? "▲" : "▼"}</span>
      </button>
      {open && (
        <div
          role="listbox"
          style={{
            position: "absolute",
            top: "calc(100% + 6px)",
            right: 0,
            minWidth: 130,
            border: `1.5px solid ${C.border}`,
            borderRadius: 12,
            backgroundColor: "#ffffff",
            boxShadow: "0 8px 24px rgba(19, 38, 100, 0.14)",
            overflow: "hidden",
            zIndex: 1002,
          }}
        >
          {RATINGS_PLATFORMS.map((p) => (
            <div
              key={p.key}
              role="option"
              aria-selected={p.key === platform}
              onMouseDown={() => {
                setOpen(false);
                if (p.key !== platform) onChange(p.key);
              }}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: "7px 10px",
                cursor: "pointer",
                backgroundColor: p.key === platform ? C.headerBg : "#ffffff",
              }}
            >
              <img src={p.logo} alt="" style={{ width: 20, height: 20, objectFit: "contain", borderRadius: 4 }} />
              <span style={{ fontSize: 12, fontWeight: 700, color: C.primary, flex: 1 }}>{p.label}</span>
              {p.key === platform && <span style={{ fontSize: 12, color: C.primary }}>✓</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
