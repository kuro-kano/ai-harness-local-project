import { useId } from 'react';
import type { ComponentProps } from 'react';
import { Effort } from '@harness/shared';
import { modelOptions, modelProblem } from '@/lib/models.ts';
import type { effortChoice } from '@/lib/models.ts';
import { useModels } from '@/lib/queries.ts';
import { cn } from '@/lib/utils.ts';
import { NativeSelect } from './ui/native-select.tsx';

type SelectProps = Omit<ComponentProps<typeof NativeSelect>, 'value' | 'defaultValue' | 'onChange' | 'children'>;

/**
 * The one picker for a model, everywhere a model is chosen (DESIGN.md "เลือก model ได้อิสระ", decision 4): version,
 * price, and why a model cannot be used. It shows what is stored and changes nothing by itself (decision 31).
 * `''` as `value`: none is chosen yet.
 */
export function ModelSelect({
  value,
  original,
  kinds,
  planner,
  unlisted,
  onChange,
  className,
  'aria-describedby': describedBy,
  ...props
}: SelectProps & Parameters<typeof modelOptions>[1] & Parameters<typeof modelProblem>[2] & { onChange: (model: string) => void }) {
  const { data } = useModels();
  const problemId = useId();
  const problem = modelProblem(data, value, { unlisted });
  return (
    <>
      <NativeSelect
        {...props}
        value={value}
        aria-invalid={problem !== null}
        aria-describedby={[describedBy, problem && problemId].filter(Boolean).join(' ') || undefined}
        onChange={(e) => onChange(e.target.value)}
        className={cn('text-ellipsis', className)}
      >
        {modelOptions(data, { value, original, kinds, planner }).map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.text}
          </option>
        ))}
      </NativeSelect>
      {problem ? (
        <p id={problemId} className="mt-1 mb-0 text-small">
          ใช้ไม่ได้: {problem}
        </p>
      ) : null}
    </>
  );
}

/** The effort beside it, from `effortChoice()`. A page leaves it out for a model without `options`. */
export function EffortSelect({ choice: { shown, options }, onChange, ...props }: SelectProps & { choice: ReturnType<typeof effortChoice>; onChange: (effort: Effort) => void }) {
  return (
    <NativeSelect {...props} value={shown ?? ''} aria-invalid={shown === null} onChange={(e) => onChange(Effort.parse(e.target.value))}>
      {shown === null ? (
        <option value="" disabled>
          เลือก effort
        </option>
      ) : null}
      {options.map((effort) => (
        <option key={effort} value={effort}>
          {effort}
        </option>
      ))}
    </NativeSelect>
  );
}
