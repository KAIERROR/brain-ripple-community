import type * as React from 'react';
import { useLayoutEffect, useState } from 'react';

import { IconX } from './icons.tsx';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from './input-group.tsx';
import { cn } from './class-names.ts';

function SearchInput({
  className,
  children,
  onInput,
  onKeyDown,
  ...props
}: Omit<React.ComponentProps<'input'>, 'type'>) {
  const [typed, setTyped] = useState(() => filledWith(props.defaultValue));
  const filled = props.value === undefined ? typed : filledWith(props.value);
  return (
    <InputGroup className={className}>
      <InputGroupInput
        {...props}
        className={searchFieldClasses}
        onInput={(event) => {
          if (props.value === undefined)
            setTyped(event.currentTarget.value !== '');
          onInput?.(event);
        }}
        onKeyDown={(event) => {
          if (!clearOnEscape(event)) onKeyDown?.(event);
        }}
        type="search"
      />
      {children}
      {filled ? <SearchClear /> : null}
    </InputGroup>
  );
}

function filledWith(value: React.ComponentProps<'input'>['value']): boolean {
  return value !== undefined && String(value) !== '';
}

function SearchFieldReporting({
  onFilled,
  ...props
}: React.ComponentProps<typeof InputGroupInput> & {
  onFilled: (filled: boolean) => void;
}) {
  const filled = filledWith(props.value);
  useLayoutEffect(() => { onFilled(filled); }, [filled, onFilled]);
  return (
    <InputGroupInput
      {...props}
      className={cn(props.className, searchFieldClasses)}
      type="search"
    />
  );
}

const searchFieldClasses =
  'appearance-none [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none';

/** Through the browser's own setter and an input event, so a controlled field hears it as if the person had typed. */
function clearSearch(input: HTMLInputElement) {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, '');
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Esc empties a filled field and stops there; on an empty one it is left to the dialog or menu around it. */
function clearOnEscape(event: React.KeyboardEvent<HTMLInputElement>): boolean {
  const input = event.currentTarget;
  if (
    event.key !== 'Escape' ||
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    input.value === ''
  )
    return false;
  event.preventDefault();
  event.stopPropagation();
  (
    event as unknown as { preventBaseUIHandler?: () => void }
  ).preventBaseUIHandler?.();
  clearSearch(input);
  return true;
}

function SearchClear() {
  return (
    <InputGroupAddon
      align="inline-end"
      className="group-has-[[data-slot=input-group-control]:disabled]/input-group:hidden"
      data-slot="search-clear"
    >
      <InputGroupButton
        aria-label="清除搜尋"
        onClick={(event) => {
          const input = event.currentTarget
            .closest('[data-slot=input-group]')
            ?.querySelector<HTMLInputElement>(
              'input[data-slot=input-group-control]',
            );
          if (!input) return;
          clearSearch(input);
          input.focus();
        }}
        onMouseDown={(event) => { event.preventDefault(); }}
        size="icon-xs"
        variant="ghost"
      >
        <IconX />
      </InputGroupButton>
    </InputGroupAddon>
  );
}

export { clearOnEscape, SearchClear, SearchFieldReporting, SearchInput };
