// Shared, framework-agnostic reproduction scenarios executed against both:
//   - origin/main (b8346a23d) -> repro/vendor/react-main.esm.js
//   - sebmck/one-update-path (b214eaf6c) -> repro/vendor/react-fork.esm.js
//
// Zero mock schedulers: concurrent scenarios use real React time-slicing (~10ms busy work)
// plus a microtask-queued flushSync between slices.

function busyWait(ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // Burn time so React's real Scheduler yields at the 5ms frame budget.
  }
}

function nextMacrotask(ms = 60) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export const SCENARIOS = [
  {
    id: 'bug-1-stale-context',
    number: '1',
    title: 'Stale Context Tearing in Resumed Direct-Added Subtree',
    severity: 'Correctness / UI Tearing',
    location: 'packages/react-reconciler/src/ReactFiberPausedRender.js:732',
    summary:
      'When a concurrent transition adds a component via Direct Updates (Added entry), yields, and an urgent commit updates a ContextProvider above a React.memo boundary, resuming the transition commits the stale context value ("v1" instead of "v2").',
    rootCause:
      'markOutdatedReadsInTree() iterates forEachDirectUpdate() and checks `if (work !== null && readsChangedContext(work, changedContexts))`. Direct-added entries store `work = null`, so newly added subtrees are never scanned for invalidated context reads.',
    code: `const Ctx = React.createContext('v1');

function Consumer() {
  const value = React.useContext(Ctx);
  return <span>{value}</span>;
}

const Subtree = React.memo(function Subtree() {
  const [show, setShow] = React.useState(false);
  return (
    <>
      <div>{show ? <Consumer /> : null}</div>
      <SlowSibling show={show} />
    </>
  );
});

// 1. startTransition(() => setShow(true)) -> adds <Consumer /> directly with 'v1', yields before <SlowSibling />
// 2. Urgent flushSync(() => setCtx('v2')) commits while transition is paused
// 3. Transition resumes -> commits <span>v1</span> instead of <span>v2</span>`,
    async run(lib, container) {
      const {React, ReactDOM, ReactDOMClient} = lib;
      const h = React.createElement;
      const root = ReactDOMClient.createRoot(container);
      const Ctx = React.createContext('v1');
      let setCtx;
      let setShow;
      let interrupted = false;

      function Consumer() {
        const value = React.useContext(Ctx);
        if (!interrupted && value === 'v1') {
          interrupted = true;
          busyWait(15);
          queueMicrotask(() => {
            ReactDOM.flushSync(() => {
              setCtx('v2');
            });
          });
        }
        return h('span', null, value);
      }

      function SlowSibling({show}) {
        return h('i', null, show ? 'yes' : 'no');
      }

      const Subtree = React.memo(function Subtree() {
        const [show, _setShow] = React.useState(false);
        setShow = _setShow;
        return h(
          React.Fragment,
          null,
          h('div', null, show ? h(Consumer) : null),
          h(SlowSibling, {show}),
        );
      });

      function App() {
        const [ctx, _setCtx] = React.useState('v1');
        setCtx = _setCtx;
        return h(Ctx.Provider, {value: ctx}, h(Subtree));
      }

      try {
        ReactDOM.flushSync(() => {
          root.render(h(App));
        });
        React.startTransition(() => {
          setShow(true);
        });
        await nextMacrotask(120);

        const actual = container.innerHTML;
        const expected = '<div><span>v2</span></div><i>yes</i>';
        return {
          passed: actual === expected,
          expected,
          actual,
          detail:
            actual === expected
              ? 'Consumer re-rendered with fresh context "v2".'
              : 'UI TORN: Consumer committed stale context "v1" after provider updated to "v2".',
        };
      } finally {
        root.unmount();
      }
    },
  },
  {
    id: 'bug-2-leaked-cleanup',
    number: '2',
    title: 'Silently Leaked useEffect Cleanup on Direct-Removed Subtree',
    severity: 'Resource / Memory Leak',
    location: 'packages/react-reconciler/src/ReactFiberPausedRender.js:1236',
    summary:
      'When a paused transition marks a subtree for direct removal (while it has no passive effects yet), and an urgent commit mounts a useEffect inside a descendant during the pause, resuming the transition removes the DOM nodes but never invokes the effect cleanup.',
    rootCause:
      'findOutdatedChildren() only checks `changes.self > since` on the direct-removed fiber, ignoring `changes.below`. Because the parent fiber never receives the Passive flag, commitDirectPassiveEffects() never runs on unmount.',
    code: `function EffectLeaf() {
  React.useEffect(() => {
    events.push('mount');
    return () => events.push('cleanup'); // <-- NEVER CALLED on fork
  }, []);
  return <b>leaf</b>;
}

// 1. startTransition(() => setShow(false)) records <Wrapper /> as Removed (no PassiveStatic yet), yields before <Tail />
// 2. Urgent flushSync(() => setMountLeaf(true)) mounts <EffectLeaf /> inside <Wrapper />
// 3. Transition resumes -> DOM is removed, but events === ['mount'] (cleanup leaked)`,
    async run(lib, container) {
      const {React, ReactDOM, ReactDOMClient} = lib;
      const h = React.createElement;
      const root = ReactDOMClient.createRoot(container);
      let setShow;
      let setMountLeaf;
      let interrupted = false;
      const events = [];

      function EffectLeaf() {
        React.useEffect(() => {
          events.push('mount');
          return () => {
            events.push('cleanup');
          };
        }, []);
        return h('b', null, 'leaf');
      }

      function Inner() {
        const [mountLeaf, _setMountLeaf] = React.useState(false);
        setMountLeaf = _setMountLeaf;
        return h('span', null, mountLeaf ? h(EffectLeaf) : null);
      }

      function Wrapper() {
        return h('section', null, h(Inner));
      }

      function DirectRemover({show}) {
        return h('div', null, show ? h(Wrapper) : null);
      }

      function PausePoint({show}) {
        if (!show && !interrupted) {
          interrupted = true;
          busyWait(15);
          queueMicrotask(() => {
            ReactDOM.flushSync(() => {
              setMountLeaf(true);
            });
          });
        }
        return h('i', null, show ? 'shown' : 'hidden');
      }

      function Tail({show}) {
        return h('u', null, show ? 'shown' : 'hidden');
      }

      function App() {
        const [show, _setShow] = React.useState(true);
        setShow = _setShow;
        return h(
          React.Fragment,
          null,
          h(DirectRemover, {show}),
          h(PausePoint, {show}),
          h(Tail, {show}),
        );
      }

      try {
        ReactDOM.flushSync(() => {
          root.render(h(App));
        });
        React.startTransition(() => {
          setShow(false);
        });
        await nextMacrotask(120);

        const actual = JSON.stringify({dom: container.innerHTML, events});
        const expected = JSON.stringify({
          dom: '<div></div><i>hidden</i><u>hidden</u>',
          events: ['mount', 'cleanup'],
        });
        const passed =
          container.innerHTML === '<div></div><i>hidden</i><u>hidden</u>' &&
          events.length === 2 &&
          events[0] === 'mount' &&
          events[1] === 'cleanup';
        return {
          passed,
          expected,
          actual,
          detail: passed
            ? 'DOM unmounted and passive cleanup ran.'
            : 'LEAK: DOM unmounted, but EffectLeaf cleanup was silently skipped.',
        };
      } finally {
        root.unmount();
      }
    },
  },
  {
    id: 'bug-3-perf-track-update',
    number: '3',
    title: 'Performance Track Drops Pure Direct-Update Child Renders',
    severity: 'DevTools / Profiling Regression',
    location: 'packages/react-reconciler/src/ReactFiberCommitWork.js:3865',
    summary:
      'When a parent updates and all changed children take the Direct Updates fast path (zero child fibers allocated), Chrome DevTools Component Performance Track completely omits those child renders.',
    rootCause:
      'recursivelyTraversePassiveMountEffects() gates logEarlyRenders() on `parentFiber.alternate.child !== parentFiber.child` (or `subtreeFlags & subtreeMask`). When all updates are direct, child pointers are unchanged and subtreeFlags has no PassiveMask bits, so logEarlyRenders() is skipped.',
    code: `function DirectChild({count}) {
  return <span>{count}</span>;
}
function Parent() {
  const [count, setCount] = React.useState(0);
  return <div><DirectChild count={count} /></div>;
}
// Updating count -> Parent is logged to Performance Track, DirectChild is missing`,
    async run(lib, container) {
      const {React, ReactDOM, ReactDOMClient} = lib;
      const h = React.createElement;
      const root = ReactDOMClient.createRoot(container);
      let setCount;

      const recorded = [];
      const origMeasure = performance.measure.bind(performance);
      const origTimeStamp = console.timeStamp
        ? console.timeStamp.bind(console)
        : null;
      performance.measure = (...args) => {
        recorded.push(args[0]);
        try {
          return origMeasure(...args);
        } catch {
          return undefined;
        }
      };
      console.timeStamp = (...args) => {
        recorded.push(args[0]);
        if (origTimeStamp) origTimeStamp(...args);
      };

      function DirectChild({count}) {
        busyWait(2);
        return h('span', null, count);
      }

      function Parent() {
        const [count, _setCount] = React.useState(0);
        setCount = _setCount;
        busyWait(2);
        return h('div', null, h(DirectChild, {count}));
      }

      try {
        ReactDOM.flushSync(() => {
          root.render(h(Parent));
        });
        await nextMacrotask(30);
        recorded.length = 0;

        ReactDOM.flushSync(() => {
          setCount(1);
        });
        await nextMacrotask(30);

        const names = recorded
          .filter(x => typeof x === 'string')
          .map(s => s.replace(/^\u200b+/, ''));
        const hasParent = names.includes('Parent');
        const hasChild = names.includes('DirectChild');
        const passed = hasParent && hasChild;
        return {
          passed,
          expected: 'Includes both "Parent" and "DirectChild"',
          actual: JSON.stringify(
            names.filter(n => n === 'Parent' || n === 'DirectChild'),
          ),
          detail: passed
            ? 'Both Parent and DirectChild appeared in Performance Track.'
            : 'Parent was logged, but DirectChild was completely missing from Performance Track.',
        };
      } finally {
        performance.measure = origMeasure;
        if (origTimeStamp) console.timeStamp = origTimeStamp;
        root.unmount();
      }
    },
  },
  {
    id: 'bug-3b-perf-track-mount',
    number: '3b',
    title: 'Performance Track Drops Direct-Mounted React.memo & ClassComponent',
    severity: 'DevTools / Profiling Regression',
    location: 'packages/react-reconciler/src/ReactFiberCommitWork.js:3798',
    summary:
      'Even when logEarlyRenders() does run, logEarlyMounts() checks `if (fiber.tag === FunctionComponent)` and silently ignores SimpleMemoComponent, ForwardRef, and ClassComponent.',
    rootCause:
      'logEarlyMounts() only matches `fiber.tag === FunctionComponent`, omitting React.memo (SimpleMemoComponent), React.forwardRef (ForwardRef), and ClassComponent.',
    code: `const MemoChild = React.memo(function MemoChild() { return <span>memo</span>; });
class ClassChild extends React.Component { render() { return <b>class</b>; } }
// Mounting both via direct updates omits both from Performance Track`,
    async run(lib, container) {
      const {React, ReactDOM, ReactDOMClient} = lib;
      const h = React.createElement;
      const root = ReactDOMClient.createRoot(container);
      let setShow;

      const recorded = [];
      const origMeasure = performance.measure.bind(performance);
      const origTimeStamp = console.timeStamp
        ? console.timeStamp.bind(console)
        : null;
      performance.measure = (...args) => {
        recorded.push(args[0]);
        try {
          return origMeasure(...args);
        } catch {
          return undefined;
        }
      };
      console.timeStamp = (...args) => {
        recorded.push(args[0]);
        if (origTimeStamp) origTimeStamp(...args);
      };

      const MemoChild = React.memo(function MemoChild() {
        busyWait(2);
        return h('span', null, 'memo');
      });

      class ClassChild extends React.Component {
        render() {
          busyWait(2);
          return h('b', null, 'class');
        }
      }

      function SiblingWithFiber({show}) {
        return h(
          React.Suspense,
          {fallback: null},
          h('em', null, show ? 'on' : 'off'),
        );
      }

      function Parent() {
        const [show, _setShow] = React.useState(false);
        setShow = _setShow;
        busyWait(2);
        return h(
          React.Fragment,
          null,
          h(
            'div',
            null,
            show
              ? h(React.Fragment, null, h(MemoChild), h(ClassChild))
              : null,
          ),
          h(SiblingWithFiber, {show}),
        );
      }

      try {
        ReactDOM.flushSync(() => {
          root.render(h(Parent));
        });
        await nextMacrotask(30);
        recorded.length = 0;

        ReactDOM.flushSync(() => {
          setShow(true);
        });
        await nextMacrotask(30);

        const names = recorded
          .filter(x => typeof x === 'string')
          .map(s => s.replace(/^\u200b+/, ''));
        const found = names.filter(
          n => n === 'MemoChild' || n === 'ClassChild',
        );
        const passed =
          names.includes('MemoChild') && names.includes('ClassChild');
        return {
          passed,
          expected: 'Includes both "MemoChild" and "ClassChild"',
          actual: JSON.stringify(found),
          detail: passed
            ? 'Both MemoChild and ClassChild appeared in Performance Track.'
            : 'Direct-mounted MemoChild and ClassChild were dropped by logEarlyMounts().',
        };
      } finally {
        performance.measure = origMeasure;
        if (origTimeStamp) console.timeStamp = origTimeStamp;
        root.unmount();
      }
    },
  },
  {
    id: 'bug-4-class-crash',
    number: '4',
    title: 'Uncaught Commit-Phase TypeError on Class Component Render-Phase setState',
    severity: 'Fatal Runtime Crash',
    location: 'packages/react-reconciler/src/ReactFiberEarlyRender.js:526',
    summary:
      'A ClassComponent updated via early render that calls `this.setState(...)` during render triggers an uncaught TypeError in commitEarlyRender(), crashing the commit phase.',
    rootCause:
      'commitEarlyRender() calls `hasPendingUpdate(permanent.memoizedState)`. For a ClassComponent, `memoizedState` is the user `this.state` object rather than a Hook linked list, so `hook = hook.next` becomes `undefined` and `hook.queue` throws.',
    code: `class DerivedClass extends React.Component {
  state = { synced: 0 };
  render() {
    if (this.props.val !== this.state.synced) {
      this.setState({ synced: this.props.val });
    }
    return <span>{this.props.val}-{this.state.synced}</span>;
  }
}
// Updating Parent's val -> crashes with:
// TypeError: Cannot read properties of undefined (reading 'queue')`,
    async run(lib, container) {
      const {React, ReactDOM, ReactDOMClient} = lib;
      const h = React.createElement;
      const root = ReactDOMClient.createRoot(container);
      let setVal;

      class DerivedClass extends React.Component {
        constructor(props) {
          super(props);
          this.state = {synced: 0};
        }
        render() {
          if (this.props.val !== this.state.synced) {
            this.setState({synced: this.props.val});
          }
          return h('span', null, `${this.props.val}-${this.state.synced}`);
        }
      }

      function Parent() {
        const [val, _setVal] = React.useState(0);
        setVal = _setVal;
        return h('div', null, h(DerivedClass, {val}));
      }

      const origError = console.error;
      console.error = () => {};
      try {
        ReactDOM.flushSync(() => {
          root.render(h(Parent));
        });
        let caught = null;
        try {
          ReactDOM.flushSync(() => {
            setVal(1);
          });
          await nextMacrotask(30);
        } catch (err) {
          caught = err;
        }
        const actual = caught
          ? `${caught.name}: ${caught.message}`
          : container.innerHTML;
        const expected = '<div><span>1-1</span></div>';
        const passed = !caught && container.innerHTML === expected;
        return {
          passed,
          expected,
          actual,
          detail: passed
            ? 'Rendered cleanly to 1-1 without crashing.'
            : `CRASH: ${actual}`,
        };
      } finally {
        console.error = origError;
        try {
          root.unmount();
        } catch {}
      }
    },
  },
  {
    id: 'bug-5-shared-props-double-render',
    number: '5',
    title: 'Duplicate Component Renders on Direct-Mount Fallback with Shared Props',
    severity: 'Wasted Renders / Broken Cache',
    location: 'packages/react-reconciler/src/ReactFiberEarlyRender.js:376',
    summary:
      'When direct mounting falls back to fibers (e.g. a sibling Suspense boundary) and multiple elements share a props object (as with hoisted empty/constant props via jsx-runtime), takeMount() pops and discards valid cached fibers, causing components to mount-render twice.',
    rootCause:
      'takeMount() calls `fibers.shift()` before verifying `fiber.elementType === element.type && fiber.key === element.key`. On a type/key mismatch, the shifted fiber is discarded instead of retained for its matching component.',
    code: `const sharedProps = {}; // e.g., hoisted constant props object via jsx-runtime
// <CompA {...sharedProps} /> (returns <Inner {...sharedProps} />)
// <CompB {...sharedProps} />
// <NeedsFiber /> (triggers fallback from direct mount -> fiber mount)
// Expected renders: ['CompA', 'Inner', 'CompB', 'NeedsFiber']
// Actual on fork:   ['CompA', 'Inner', 'CompB', 'NeedsFiber', 'Inner', 'CompB']`,
    async run(lib, container) {
      const {React, JSXRuntime, ReactDOM, ReactDOMClient} = lib;
      const {jsx, jsxs, Fragment} = JSXRuntime;
      const root = ReactDOMClient.createRoot(container);
      let setShow;
      const renders = [];
      const sharedProps = {};

      function Inner() {
        renders.push('Inner');
        return jsx('i', {children: 'inner'});
      }

      function CompA() {
        renders.push('CompA');
        return jsx(Inner, sharedProps);
      }

      function CompB() {
        renders.push('CompB');
        return jsx('b', {children: 'B'});
      }

      function NeedsFiber() {
        renders.push('NeedsFiber');
        return jsx(React.Suspense, {
          fallback: null,
          children: jsx('em', {children: 'ok'}),
        });
      }

      function App() {
        const [show, _setShow] = React.useState(false);
        setShow = _setShow;
        return jsx('div', {
          children: show
            ? jsxs(Fragment, {
                children: [
                  jsx(CompA, sharedProps),
                  jsx(CompB, sharedProps),
                  jsx(NeedsFiber, {}),
                ],
              })
            : null,
        });
      }

      try {
        ReactDOM.flushSync(() => {
          root.render(jsx(App, {}));
        });
        renders.length = 0;

        ReactDOM.flushSync(() => {
          setShow(true);
        });
        await nextMacrotask(30);

        const expected = ['CompA', 'Inner', 'CompB', 'NeedsFiber'];
        const passed = JSON.stringify(renders) === JSON.stringify(expected);
        return {
          passed,
          expected: JSON.stringify(expected),
          actual: JSON.stringify(renders),
          detail: passed
            ? 'Each component rendered exactly once.'
            : `DOUBLE RENDER: Inner and CompB were re-executed after keepMounts/takeMount discarded them.`,
        };
      } finally {
        root.unmount();
      }
    },
  },
];
