"use client";

/**
 * A failure in one section of a page stays in that section.
 *
 * Before this, a throw anywhere inside a panel - a render-time TypeError on an
 * unexpected payload shape, not a failed fetch - propagated to the route's
 * error boundary and replaced the entire page with "Couldn't load this page".
 * The admin then could not see the sections that had loaded fine, and nothing
 * said which part broke. The fetch path already isolated its own failures; the
 * render path did not, so the page was only as safe as its least careful panel.
 *
 * The boundary names the section and the error, and its retry resets the
 * boundary before re-running the loader, so a transient render failure is
 * recoverable without a reload.
 */

import * as React from "react";
import { LoadFailedState } from "@/components/osler/admin/load-failed-state";

interface SectionBoundaryProps {
  /** What this section is, in the reader's words, for the failure line. */
  label: string;
  /** Re-runs the section's loader. */
  onRetry?: () => void;
  /** Told when this section's render threw, so a summary in the page header
   *  can stop claiming the section is fine. */
  onError?: (error: Error) => void;
  children: React.ReactNode;
}

interface SectionBoundaryState {
  error: Error | null;
}

export class SectionBoundary extends React.Component<SectionBoundaryProps, SectionBoundaryState> {
  state: SectionBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): SectionBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error) {
    this.props.onError?.(error);
  }

  private retry = () => {
    this.setState({ error: null });
    this.props.onRetry?.();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <LoadFailedState
        onRetry={this.retry}
        detail={`${this.props.label}: ${error.message || String(error)}`}
      />
    );
  }
}
