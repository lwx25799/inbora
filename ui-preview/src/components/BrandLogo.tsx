import * as React from "react";

export function BrandSymbol({
  size = 24,
  className = "",
}: {
  size?: number;
  className?: string;
}): React.ReactElement {
  return (
    <svg
      viewBox="0 0 256 256"
      width={size}
      height={size}
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M125 28 Q128 22 131 28 C134 64 150 80 186 83 Q192 86 186 89 C150 92 134 108 131 144 Q128 150 125 144 C122 108 106 92 70 89 Q64 86 70 83 C106 80 122 64 125 28 Z" />
      <path d="M24 132 A20 20 0 0 1 44 112 H76 C98 112 98 176 128 176 C158 176 158 112 180 112 H212 A20 20 0 0 1 232 132 V180 A48 48 0 0 1 184 228 H72 A48 48 0 0 1 24 180 Z" />
    </svg>
  );
}

export function BrandTile({
  size = 28,
  className = "",
}: {
  size?: number;
  className?: string;
}): React.ReactElement {
  const uid = React.useId().replace(/:/g, "");
  return (
    <svg
      viewBox="0 0 256 256"
      width={size}
      height={size}
      aria-hidden="true"
      className={`shrink-0 drop-shadow-[0_1px_2px_rgba(8,61,54,0.18)] ${className}`}
    >
      <defs>
        <linearGradient id={`${uid}-bg`} x1="28" y1="16" x2="228" y2="240" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1A8273" />
          <stop offset="55%" stopColor="#0F5C52" />
          <stop offset="100%" stopColor="#083D36" />
        </linearGradient>
        <radialGradient id={`${uid}-glow`} cx="68" cy="52" r="158" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#8AF4E2" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#8AF4E2" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${uid}-rim`} x1="128" y1="0" x2="128" y2="256" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.34" />
          <stop offset="45%" stopColor="#FFFFFF" stopOpacity="0.08" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0.18" />
        </linearGradient>
        <linearGradient id={`${uid}-back`} x1="128" y1="50" x2="128" y2="152" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#84EFE0" />
          <stop offset="100%" stopColor="#35A694" />
        </linearGradient>
        <linearGradient id={`${uid}-mid`} x1="128" y1="72" x2="128" y2="184" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F2FBF8" />
          <stop offset="100%" stopColor="#C8E3DC" />
        </linearGradient>
        <linearGradient id={`${uid}-tray`} x1="128" y1="116" x2="128" y2="218" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="65%" stopColor="#F8F3EA" />
          <stop offset="100%" stopColor="#E5DCCB" />
        </linearGradient>
        <radialGradient id={`${uid}-aura`} cx="128" cy="96" r="56" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFD479" stopOpacity="0.40" />
          <stop offset="100%" stopColor="#FFD479" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${uid}-star`} x1="104" y1="50" x2="152" y2="138" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFECA8" />
          <stop offset="48%" stopColor="#F5A63B" />
          <stop offset="100%" stopColor="#D47A18" />
        </linearGradient>
      </defs>

      <rect width="256" height="256" rx="56" fill={`url(#${uid}-bg)`} />
      <rect width="256" height="256" rx="56" fill={`url(#${uid}-glow)`} />
      <rect x="1.5" y="1.5" width="253" height="253" rx="54.5" fill="none" stroke={`url(#${uid}-rim)`} strokeWidth="2" />

      <rect x="68" y="50" width="120" height="106" rx="20" fill={`url(#${uid}-back)`} />
      <rect x="68.75" y="50.75" width="118.5" height="104.5" rx="19.25" fill="none" stroke="#D2FFF8" strokeOpacity="0.48" strokeWidth="1.5" />

      <rect x="48" y="76" width="160" height="114" rx="22" fill="#062B26" fillOpacity="0.22" />
      <rect x="48" y="72" width="160" height="116" rx="22" fill={`url(#${uid}-mid)`} />
      <rect x="48.75" y="72.75" width="158.5" height="114.5" rx="21.25" fill="none" stroke="#FFFFFF" strokeOpacity="0.72" strokeWidth="1.5" />
      <rect x="64" y="90" width="34" height="7" rx="3.5" fill="#9BC2B9" />
      <rect x="64" y="103" width="22" height="7" rx="3.5" fill="#B5D4CD" />

      <path fill="#052621" fillOpacity="0.34" d="M34 140 A18 18 0 0 1 52 122 H80 C100 122 100 174 128 174 C156 174 156 122 176 122 H204 A18 18 0 0 1 222 140 V184 A40 40 0 0 1 182 224 H74 A40 40 0 0 1 34 184 Z" />
      <path fill={`url(#${uid}-tray)`} d="M34 134 A18 18 0 0 1 52 116 H80 C100 116 100 168 128 168 C156 168 156 116 176 116 H204 A18 18 0 0 1 222 134 V178 A40 40 0 0 1 182 218 H74 A40 40 0 0 1 34 178 Z" />
      <path fill="none" stroke="#FFFFFF" strokeOpacity="0.92" strokeWidth="2" d="M35 134 A17 17 0 0 1 52 117 H80 C99 117 99 169 128 169 C157 169 157 117 176 117 H204 A17 17 0 0 1 221 134" />

      <circle cx="128" cy="96" r="54" fill={`url(#${uid}-aura)`} />
      <path fill="#083831" fillOpacity="0.18" d="M126 57 Q128 52 130 57 C133 84 144 95 171 98 Q176 100 171 102 C144 105 133 116 130 143 Q128 148 126 143 C123 116 112 105 85 102 Q80 100 85 98 C112 95 123 84 126 57 Z" />
      <path fill={`url(#${uid}-star)`} d="M126 51 Q128 46 130 51 C133 78 144 89 171 92 Q176 94 171 96 C144 99 133 110 130 137 Q128 142 126 137 C123 110 112 99 85 96 Q80 94 85 92 C112 89 123 78 126 51 Z" />
      <path fill="#FFE6A3" d="M201 34 Q202.5 31 204 34 C205.2 41.5 207.5 43.8 215 45 Q218 46.5 215 48 C207.5 49.2 205.2 51.5 204 59 Q202.5 62 201 59 C199.8 51.5 197.5 49.2 190 48 Q187 46.5 190 45 C197.5 43.8 199.8 41.5 201 34 Z" />
    </svg>
  );
}

export function BrandWordmark({
  height = 15,
  className = "",
}: {
  height?: number;
  className?: string;
}): React.ReactElement {
  const width = Math.round((height / 176) * 544);
  return (
    <svg
      viewBox="0 0 544 176"
      width={width}
      height={height}
      fill="currentColor"
      aria-label="inbora"
      className={className}
    >
      <g transform="translate(19 -34)">
        <circle cx="9" cy="60" r="10.2" />
        <path d="M0 94 H18 V194 H0 Z" />
        <path d="M42 194 V94 H60 V110 C67 98 78 91.5 91.5 91.5 C109 91.5 120 104 120 126 V194 H102 V128 C102 114 95.5 107 84 107 C71 107 60 116 60 130 V194 Z" />
        <path
          fillRule="evenodd"
          d="M146 48 H164 V108 C172 97 183 91.5 195.5 91.5 C216.5 91.5 230 112.5 230 144 C230 175.5 216.5 196.5 195.5 196.5 C183 196.5 172 191 164 180 V194 H146 Z M189.5 107 C174 107 164 121 164 144 C164 167 174 181 189.5 181 C203 181 212 167.5 212 144 C212 120.5 203 107 189.5 107 Z"
        />
        <path
          fillRule="evenodd"
          d="M291 91.5 C318 91.5 335 112.5 335 144 C335 175.5 318 196.5 291 196.5 C264 196.5 247 175.5 247 144 C247 112.5 264 91.5 291 91.5 Z M291 107 C275 107 265 121 265 144 C265 167 275 181 291 181 C307 181 317 167 317 144 C317 121 307 107 291 107 Z"
        />
        <path d="M356 94 H374 V110 C380 98 390 91.5 403.5 91.5 H411 V108.5 H400.5 C384 108.5 374 118 374 134 V194 H356 Z" />
        <path
          fillRule="evenodd"
          d="M487 94 H505 V194 H487 V178 C479 190 468 196.5 456 196.5 C436.5 196.5 423 175.5 423 144 C423 112.5 436.5 91.5 456 91.5 C468 91.5 479 97 487 108 Z M462 107 C450 107 441 120.5 441 144 C441 167.5 450 181 462 181 C477.5 181 487 167 487 144 C487 121 477.5 107 462 107 Z"
        />
      </g>
    </svg>
  );
}
