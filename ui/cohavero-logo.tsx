import React from "react";

/**
 * Vectorized Cohavero emblem from Orchestration's approved brand concept
 * (cohavero-logo-v2 / cohavero-dark-ui: 3 stepped rising lanes + warm human-decision accent).
 */
export function CohaveroMark({ className = "cohavero-brand-mark", size = 20 }: { className?: string; size?: number }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      {/* Top stepped ribbon */}
      <path
        d="M17.5 29V22.5C17.5 20 19.3 18.2 21.8 18.2H23.2L30.8 9.2C31.7 8.1 33 7.5 34.4 7.5H39.8L26.2 25.8C24.8 27.8 22.6 29 20.1 29H17.5Z"
        fill="#86BCC9"
      />
      {/* Warm human-decision parallelogram accent */}
      <path
        d="M42.8 17.8L50.6 7.5H59.2L51.4 17.8H42.8Z"
        fill="#F6B672"
      />
      {/* Middle stepped ribbon */}
      <path
        d="M10.5 44.5V37.6C10.5 35.1 12.5 33.1 15 33.1H24.2C26.2 33.1 28.1 32.3 29.5 30.8L38.3 21.5H49.2L33.8 36.8C31.3 39.3 27.9 40.7 24.4 40.7H19.4C18.3 40.7 17.4 41.6 17.4 42.7V44.5H10.5Z"
        fill="#86BCC9"
      />
      {/* Bottom longest stepped ribbon */}
      <path
        d="M4.5 58V50.8C4.5 48.2 6.6 46.1 9.2 46.1H26.4C29.1 46.1 31.7 45.1 33.7 43.3L48.6 30.5H59.8L37.4 50.6C34.4 53.3 30.6 54.8 26.6 54.8H14.5C13.1 54.8 12 55.9 12 57.3V58H4.5Z"
        fill="#86BCC9"
      />
    </svg>
  );
}
