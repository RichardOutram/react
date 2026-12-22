'use strict';

let React;
let ReactDOM;
let ReactDOMClient;
let JSXRuntime;
let Scheduler;
let act;
let waitFor;
let assertLog;

describe('Audit of sebmck/one-update-path candidate bugs', () => {
  let container;
  let root;
  let timeStampCalls;
  let origTimeStamp;
  let origMeasure;
  let origClearMeasures;

  beforeEach(() => {
    jest.resetModules();
    timeStampCalls = [];
    origTimeStamp = console.timeStamp;
    origMeasure = performance.measure;
    origClearMeasures = performance.clearMeasures;
    console.timeStamp = (...args) => {
      timeStampCalls.push(args);
    };
    performance.measure = (...args) => {
      timeStampCalls.push(args);
    };
    performance.clearMeasures = () => {};
    React = require('react');
    ReactDOM = require('react-dom');
    ReactDOMClient = require('react-dom/client');
    JSXRuntime = require('react/jsx-runtime');
    Scheduler = require('scheduler');
    ({act, waitFor, assertLog} = require('internal-test-utils'));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = ReactDOMClient.createRoot(container);
  });

  afterEach(() => {
    document.body.removeChild(container);
    console.timeStamp = origTimeStamp;
    performance.measure = origMeasure;
    performance.clearMeasures = origClearMeasures;
  });

  // BUG 1: Stale context tearing in resumed direct-added subtrees
  it('Bug 1: resumed direct-added subtree reads fresh context after urgent provider update', async () => {
    const Ctx = React.createContext('v1');
    let setCtx;
    let setShow;

    function Consumer() {
      const value = React.useContext(Ctx);
      Scheduler.log('Consumer:' + value);
      return <span>{value}</span>;
    }

    function Yielder({show}) {
      Scheduler.log('Yielder:' + show);
      return <i>{show ? 'yes' : 'no'}</i>;
    }

    const Subtree = React.memo(function Subtree() {
      const [show, _setShow] = React.useState(false);
      setShow = _setShow;
      return (
        <>
          <div>{show ? <Consumer /> : null}</div>
          <Yielder show={show} />
        </>
      );
    });

    function App() {
      const [ctx, _setCtx] = React.useState('v1');
      setCtx = _setCtx;
      return (
        <Ctx.Provider value={ctx}>
          <Subtree />
        </Ctx.Provider>
      );
    }

    await act(() => {
      root.render(<App />);
    });
    assertLog(['Yielder:false']);
    expect(container.innerHTML).toBe('<div></div><i>no</i>');

    React.startTransition(() => {
      setShow(true);
    });
    await waitFor(['Consumer:v1']);

    ReactDOM.flushSync(() => {
      setCtx('v2');
    });

    await act(() => {});
    Scheduler.unstable_clearLog();

    expect(container.innerHTML).toBe('<div><span>v2</span></div><i>yes</i>');
  });

  // BUG 2: Silently leaked useEffect cleanups on direct-removed subtrees
  it('Bug 2: direct-removed subtree runs passive cleanup for effect mounted during pause', async () => {
    let setShow;
    let setMountLeaf;
    const events = [];

    function EffectLeaf() {
      React.useEffect(() => {
        events.push('mount');
        return () => {
          events.push('cleanup');
        };
      }, []);
      return <b>leaf</b>;
    }

    function Inner() {
      const [mountLeaf, _setMountLeaf] = React.useState(false);
      setMountLeaf = _setMountLeaf;
      return <span>{mountLeaf ? <EffectLeaf /> : null}</span>;
    }

    function Wrapper() {
      return (
        <section>
          <Inner />
        </section>
      );
    }

    function DirectRemover({show}) {
      return <div>{show ? <Wrapper /> : null}</div>;
    }

    function PausePoint({show}) {
      Scheduler.log('PausePoint:' + show);
      return <i>{show ? 'shown' : 'hidden'}</i>;
    }

    function Tail({show}) {
      Scheduler.log('Tail:' + show);
      return <u>{show ? 'shown' : 'hidden'}</u>;
    }

    function App() {
      const [show, _setShow] = React.useState(true);
      setShow = _setShow;
      return (
        <>
          <DirectRemover show={show} />
          <PausePoint show={show} />
          <Tail show={show} />
        </>
      );
    }

    await act(() => {
      root.render(<App />);
    });
    assertLog(['PausePoint:true', 'Tail:true']);
    expect(events).toEqual([]);

    // Pause AFTER DirectRemover has completed (with Removed entry for Wrapper)
    // and PausePoint has run, BEFORE Tail runs.
    React.startTransition(() => {
      setShow(false);
    });
    await waitFor(['PausePoint:false']);

    // Urgent update inside Inner mounts EffectLeaf (adds PassiveStatic below Wrapper).
    ReactDOM.flushSync(() => {
      setMountLeaf(true);
    });
    expect(events).toEqual(['mount']);

    // Flush the resumed transition removing Wrapper.
    await act(() => {});
    Scheduler.unstable_clearLog();
    expect(container.innerHTML).toBe('<div></div><i>hidden</i><u>hidden</u>');
    expect(events).toEqual(['mount', 'cleanup']);
  });

  // BUG 3 (was Claim 5): Performance track drops pure direct-update renders
  it('Bug 3: component performance track logs renders when children update directly', async () => {
    let setCount;
    function DirectChild({count}) {
      Scheduler.unstable_advanceTime(5);
      return <span>{count}</span>;
    }
    function Parent() {
      const [count, _setCount] = React.useState(0);
      setCount = _setCount;
      Scheduler.unstable_advanceTime(5);
      return (
        <div>
          <DirectChild count={count} />
        </div>
      );
    }

    await act(() => {
      root.render(<Parent />);
    });

    timeStampCalls.length = 0;

    await act(() => {
      setCount(1);
    });
    expect(container.innerHTML).toBe('<div><span>1</span></div>');

    const loggedNames = timeStampCalls.map(c =>
      typeof c[0] === 'string' ? c[0].replace(/^\u200b+/, '') : c[0],
    );
    expect(loggedNames).toContain('Parent');
    expect(loggedNames).toContain('DirectChild');
  });

  // BUG 3b: logEarlyMounts only logs FunctionComponent, dropping React.memo / forwardRef / ClassComponent
  it('Bug 3b: component performance track logs direct-mounted memo and class components', async () => {
    let setShow;
    const MemoChild = React.memo(function MemoChild() {
      Scheduler.unstable_advanceTime(5);
      return <span>memo</span>;
    });
    class ClassChild extends React.Component {
      render() {
        Scheduler.unstable_advanceTime(5);
        return <b>class</b>;
      }
    }
    function SiblingWithFiber({show}) {
      return (
        <React.Suspense fallback={null}>
          <em>{show ? 'on' : 'off'}</em>
        </React.Suspense>
      );
    }
    function Parent() {
      const [show, _setShow] = React.useState(false);
      setShow = _setShow;
      Scheduler.unstable_advanceTime(5);
      return (
        <>
          <div>
            {show ? (
              <>
                <MemoChild />
                <ClassChild />
              </>
            ) : null}
          </div>
          <SiblingWithFiber show={show} />
        </>
      );
    }

    await act(() => {
      root.render(<Parent />);
    });

    timeStampCalls.length = 0;

    await act(() => {
      setShow(true);
    });
    expect(container.innerHTML).toBe(
      '<div><span>memo</span><b>class</b></div><em>on</em>',
    );

    const loggedNames = timeStampCalls.map(c =>
      typeof c[0] === 'string' ? c[0].replace(/^\u200b+/, '') : c[0],
    );
    expect(loggedNames).toContain('MemoChild');
    expect(loggedNames).toContain('ClassChild');
  });

  // BUG 4 (was Claim 6): Type confusion crash in commitEarlyRender for ClassComponent
  it('Bug 4: class component doing render-phase setState during early render does not crash', async () => {
    let setParentVal;
    const origError = console.error;
    console.error = () => {};
    try {
      class WeirdClass extends React.Component {
        state = {synced: 0};
        render() {
          if (this.props.val !== this.state.synced) {
            this.setState({synced: this.props.val});
          }
          return (
            <span>
              {this.props.val}-{this.state.synced}
            </span>
          );
        }
      }

      function Parent() {
        const [val, _setVal] = React.useState(0);
        setParentVal = _setVal;
        return (
          <div>
            <WeirdClass val={val} />
          </div>
        );
      }

      await act(() => {
        root.render(<Parent />);
      });
      expect(container.innerHTML).toBe('<div><span>0-0</span></div>');

      await act(() => {
        setParentVal(1);
      });
      expect(container.innerHTML).toBe('<div><span>1-1</span></div>');
    } finally {
      console.error = origError;
    }
  });

  // BUG 5 (was Claim 7): mountedEarly cache discards valid cached mounts on shared props object
  it('Bug 5: shared props object via jsx-runtime during direct-mount fallback does not double-render', async () => {
    let setShow;
    const renders = [];
    const sharedProps = {};

    function Inner() {
      renders.push('Inner');
      return <i>inner</i>;
    }

    function CompA() {
      renders.push('CompA');
      return JSXRuntime.jsx(Inner, sharedProps);
    }

    function CompB() {
      renders.push('CompB');
      return <b>B</b>;
    }

    function NeedsFiber() {
      renders.push('NeedsFiber');
      return (
        <React.Suspense fallback={null}>
          <em>ok</em>
        </React.Suspense>
      );
    }

    function App() {
      const [show, _setShow] = React.useState(false);
      setShow = _setShow;
      return (
        <div>
          {show
            ? JSXRuntime.jsxs(React.Fragment, {
                children: [
                  JSXRuntime.jsx(CompA, sharedProps),
                  JSXRuntime.jsx(CompB, sharedProps),
                  JSXRuntime.jsx(NeedsFiber, {}),
                ],
              })
            : null}
        </div>
      );
    }

    await act(() => {
      root.render(<App />);
    });
    renders.length = 0;

    await act(() => {
      setShow(true);
    });

    expect(renders).toEqual(['CompA', 'Inner', 'CompB', 'NeedsFiber']);
  });
});
