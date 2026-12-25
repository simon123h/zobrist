import { X } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";
import styles from "./DownloadProgress.module.css";
import { IconButton } from "./IconButton";

const { progress } = styles;

type Props = {
  bytes: number;
  /** Shown once every byte has arrived. */
  finishing: string;
  /** The bytes that have arrived so far. */
  poll: () => Promise<number>;
  /** Whether the download could still be stopped. */
  cancel: () => Promise<boolean>;
};

export function DownloadProgress({ bytes, finishing, poll, cancel }: Props) {
  const [received, setReceived] = useState(0);
  const [stopping, setStopping] = useState(false);
  const readProgress = useEffectEvent(poll);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function follow() {
      try {
        const now = await readProgress();
        if (active) setReceived(now);
      } catch {
        // The download request reports failures.
      }
      if (active) timer = setTimeout(follow, 300);
    }
    void follow();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);
  const stop = async () => {
    setStopping(true);
    try {
      if (!(await cancel())) setStopping(false);
    } catch {
      setStopping(false);
    }
  };
  return (
    <div role="status" className={progress}>
      <span>
        {received >= bytes
          ? finishing
          : stopping
            ? "Cancelling…"
            : `Downloading ${Math.floor((received / bytes) * 100)}%`}
      </span>
      <progress aria-label="Download" value={received} max={bytes} />
      {received < bytes && (
        <IconButton
          name="Cancel download"
          icon={X}
          disabled={stopping}
          onClick={stop}
        />
      )}
    </div>
  );
}
