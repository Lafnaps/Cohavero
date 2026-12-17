import React, {useEffect, useState} from 'react';

/** Closed details keep their label, but do not construct or mount heavy bodies. */
export function LazyDetails({summary, children, open, ...props}: {
  summary: React.ReactNode; children: () => React.ReactNode; open?: boolean;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(!!open);
  useEffect(() => {if (open !== undefined) setExpanded(open);}, [open]);
  return <details {...props} open={expanded} onToggle={event => {
    if (event.target === event.currentTarget) setExpanded(event.currentTarget.open);
  }}><summary>{summary}</summary>{expanded ? children() : null}</details>;
}
