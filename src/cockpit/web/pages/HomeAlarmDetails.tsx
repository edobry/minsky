import { Component, type ReactNode } from "react";
import type { WidgetData } from "../lib/widget-client";

interface Props {
  reading: WidgetData | undefined;
  fallback: ReactNode;
  children: ReactNode;
}

interface State {
  reading: WidgetData | undefined;
  failed: boolean;
}

/** Keep an independent alarm destination when an optional detail card
 * cannot render. A new reading can repair details without clearing the alarm. */
export class HomeAlarmDetails extends Component<Props, State> {
  override state: State = { reading: this.props.reading, failed: false };

  static getDerivedStateFromProps(props: Props, state: State): State | null {
    return props.reading === state.reading ? null : { reading: props.reading, failed: false };
  }

  static getDerivedStateFromError(): Pick<State, "failed"> {
    return { failed: true };
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
