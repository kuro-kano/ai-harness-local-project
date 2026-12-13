import type { ComponentProps } from 'react';
import { useCooldown } from '@/lib/cooldown.ts';
import { Switch } from './ui/switch.tsx';

/**
 * The switch of auto-accept (DESIGN.md "อนุมัติอัตโนมัติ"), for a session and for a row of the Plan
 * card. The first click acts at once. Then, for CLICK_COOLDOWN_MS and while its request
 * waits for app, further clicks do nothing: a mouse that registers one click as two would turn it
 * on and straight off again. It does not look disabled meanwhile, which would flash on every click.
 */
export function AutoAcceptSwitch({
  waiting,
  onChange,
  ...props
}: Omit<ComponentProps<typeof Switch>, 'onChange' | 'onCheckedChange'> & {
  /** A change of this switch is on its way to app. */
  waiting: boolean;
  /** The state to go to, never "the other one", so a request that is sent twice cannot undo itself. */
  onChange: (on: boolean) => void;
}) {
  const cooldown = useCooldown();
  return (
    <Switch
      {...props}
      onCheckedChange={(on) => {
        if (waiting || cooldown.active()) return;
        cooldown.start();
        onChange(on);
      }}
    />
  );
}
